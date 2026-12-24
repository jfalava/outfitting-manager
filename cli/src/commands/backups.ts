import { resolve } from "node:path";

import { secret } from "@jfalava/ui-effect-cli/prompt";
import {
  Console,
  DateTime,
  Effect,
  identity,
  Match,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { Backup, backupDue, managerCommand } from "@/backups/backup";
import {
  formatAccepted,
  formatMaintenance,
  formatNothingRan,
  formatRejected,
  formatRestored,
  formatRun,
  formatSnapshots,
  formatStatus,
} from "@/backups/display";
import { launchAgent } from "@/backups/launchd";
import { backupLive } from "@/backups/live";
import { BackupError, Job, JobState, SnapshotId, secretNames } from "@/backups/model";
import type { Processes } from "@/backups/process";
import { Secrets } from "@/backups/secrets";
import { Settings } from "@/backups/settings";
import { systemdUnits } from "@/backups/systemd";
import { scheduledTask } from "@/backups/windows";
import { reportAfterRun } from "@/report/report";
import { ui } from "@/ui";

const root = Command.make("backups").pipe(
  Command.withDescription(
    "macOS, Windows, and Linux Rustic orchestration with Effect and native credentials",
  ),
  Command.withSharedFlags({
    profile: Flag.String("profile").pipe(
      Flag.optional,
      Flag.withDescription("Independent backup profile from config.toml."),
    ),
  }),
);

const configured = Effect.fn("configured")(function* <A, E>(
  program: Effect.Effect<A, E, Settings | Secrets | Backup | Processes>,
) {
  if (!["darwin", "win32", "linux"].includes(process.platform)) {
    return yield* new BackupError({ message: "This wrapper supports macOS, Windows, and Linux." });
  }
  const options = yield* root;
  return yield* program.pipe(Effect.provide(backupLive(Option.getOrUndefined(options.profile))));
});

const printBackupJson = <S extends Schema.Constraint>(schema: S, value: S["Type"]) =>
  Schema.encodeEffect(Schema.fromJsonString(schema, { space: 2 }))(value).pipe(
    Effect.flatMap(Console.log),
  );
const jobArgument = Argument.String("job").pipe(
  Argument.withSchema(Job),
  Argument.withDescription("Job name from the selected profile's Rustic snapshots."),
);
const idArgument = Argument.String("snapshot-id").pipe(Argument.withSchema(SnapshotId));
const candidateArgument = idArgument.pipe(
  Argument.withDescription("Full ID of the snapshot that waits for review; see backups status."),
);
const selection = Flag.String("job").pipe(
  Flag.withSchema(Job),
  Flag.withDescription("Job name from the selected profile's Rustic snapshots."),
  Flag.optional,
);

/** Prints what a run of `selected` did, and fails when a job needs attention. */
const report = Effect.fn("report")(function* (
  states: ReadonlyArray<JobState>,
  selected: ReadonlyArray<Job>,
  due: boolean,
) {
  const settings = yield* Settings;
  const time = yield* DateTime.now;
  const now = DateTime.toEpochMillis(time);
  if (states.length === 0) {
    const receipts = yield* (yield* Backup).status;
    const jobs = selected.map((job) => {
      const state = receipts.find((receipt) => receipt.job === job);
      return { job, state, skipped: !due || backupDue(state, time, settings) };
    });
    return yield* Console.log(formatNothingRan(jobs, now));
  }
  yield* Console.log(formatRun(states, managerCommand(settings), now));
  if (states.some((state) => state.outcome === "failed" || state.outcome === "review-required")) {
    return yield* new BackupError({
      message: "One or more jobs failed or need review. Their last accepted backups are unchanged.",
    });
  }
  return undefined;
});

const run = Command.make(
  "run",
  { job: selection },
  Effect.fn("cli.run")(function* ({ job }) {
    yield* configured(
      Effect.gen(function* () {
        const selected = Option.isSome(job) ? [job.value] : (yield* Settings).jobs;
        yield* report(yield* (yield* Backup).run(selected, false), selected, false);
      }),
    ).pipe(reportAfterRun(["machine", "backups"]));
  }),
).pipe(Command.withDescription("Run selected backups now; no retention or prune"));

const due = Command.make(
  "run-due",
  {},
  Effect.fn("cli.runDue")(function* () {
    yield* configured(
      Effect.gen(function* () {
        const service = yield* Backup;
        const { jobs } = yield* Settings;
        const ran = yield* Effect.result(service.run(jobs, true));
        // Report only when a backup ran: this wakes hourly, and most wakes find nothing due.
        // A held or stale lock (a failure with a reason) means none ran.
        const backupsRan = Result.isSuccess(ran)
          ? ran.success.length > 0
          : ran.failure.reason === undefined;
        yield* Effect.gen(function* () {
          // A job failure must not skip the weekly check; a held or stale lock blocks it too.
          if (Result.isFailure(ran) && ran.failure.reason !== undefined) {
            return yield* ran.failure;
          }
          if (yield* service.check(false, true)) {
            yield* Console.log(ui.success("Weekly repository check passed."));
          }
          if (Result.isFailure(ran)) {
            return yield* ran.failure;
          }
          yield* report(ran.success, jobs, true);
        }).pipe(backupsRan ? reportAfterRun(["machine", "backups"]) : identity);
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Catch up backups due each profile interval (default daily after macOS 10:00, Windows 09:00, Linux 00:00) and weekly checks after Sunday 15:00",
  ),
);

const status = Command.make(
  "status",
  {
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the receipts as JSON."),
    ),
  },
  Effect.fn("cli.status")(function* ({ json }) {
    yield* configured(
      Effect.gen(function* () {
        const states = yield* (yield* Backup).status;
        if (json) {
          return yield* printBackupJson(Schema.Array(JobState), states);
        }
        const settings = yield* Settings;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        return yield* Console.log(
          formatStatus(settings.jobs, states, managerCommand(settings), now),
        );
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Show each job's last backup from local receipts, without credentials or the repository",
  ),
);

const snapshots = Command.make(
  "snapshots",
  { job: selection },
  Effect.fn("cli.snapshots")(function* ({ job }) {
    yield* configured(
      Effect.gen(function* () {
        const { hostname } = yield* Settings;
        const selected = Option.getOrUndefined(job);
        const found = yield* (yield* Backup).snapshots(selected);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* Console.log(formatSnapshots(found, { job: selected, hostname }, now));
      }),
    );
  }),
).pipe(Command.withDescription("Inspect repository snapshots, optionally filtered by job"));

const check = Command.make(
  "check",
  {
    readData: Flag.Boolean("read-data").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also verify the file data packs; this takes longer."),
    ),
  },
  Effect.fn("cli.check")(function* ({ readData }) {
    yield* configured(
      Effect.gen(function* () {
        const startedAt = yield* DateTime.now;
        yield* Console.log(
          readData
            ? "Checking repository metadata and all file data; this may take a while..."
            : "Checking repository metadata; this may take a while...",
        );
        yield* (yield* Backup).check(readData);
        const elapsedSeconds = Math.max(
          0,
          Math.round(
            (DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(startedAt)) /
              1000,
          ),
        );
        yield* Console.log(
          readData
            ? `Repository check including all file data passed (${elapsedSeconds}s).`
            : `Repository metadata check passed (${elapsedSeconds}s). Use --read-data to verify file packs.`,
        );
      }),
    );
  }),
).pipe(Command.withDescription("Check repository metadata; --read-data also verifies file packs"));

const maintenance = Command.make(
  "maintenance",
  {
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete the snapshots the preview lists and prune, in two phases."),
    ),
    acknowledgeHistory: Flag.Boolean("acknowledge-history").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "With --apply, go ahead when the repository holds snapshots this machine has no receipt for.",
      ),
    ),
  },
  Effect.fn("cli.maintenance")(function* ({ apply, acknowledgeHistory }) {
    yield* configured(
      Effect.gen(function* () {
        const settings = yield* Settings;
        const result = yield* (yield* Backup).maintenance(apply, acknowledgeHistory);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* Console.log(
          formatMaintenance(
            result,
            { applied: apply, command: managerCommand(settings), hostname: settings.hostname },
            now,
          ),
        );
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Preview retention; --apply explicitly enables forget and two-phase prune",
  ),
);

const accept = Command.make(
  "accept",
  { job: jobArgument, id: candidateArgument },
  Effect.fn("cli.accept")(function* ({ job, id }) {
    yield* configured(
      Effect.gen(function* () {
        yield* Console.log(formatAccepted(yield* (yield* Backup).accept(job, id)));
      }),
    );
  }),
).pipe(Command.withDescription("Approve the exact saved shrinkage candidate after inspection"));

const reject = Command.make(
  "reject",
  { job: jobArgument, id: candidateArgument },
  Effect.fn("cli.reject")(function* ({ job, id }) {
    yield* configured(
      Effect.gen(function* () {
        const rejected = yield* (yield* Backup).reject(job, id);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* Console.log(formatRejected(rejected, now));
      }),
    );
  }),
).pipe(
  Command.withDescription(
    "Discard the exact saved shrinkage candidate; the job backs up again in its next slot",
  ),
);

const restore = Command.make(
  "restore",
  {
    job: jobArgument,
    id: idArgument.pipe(
      Argument.withDescription("Full ID of the snapshot to restore; see backups snapshots."),
    ),
    destination: Argument.Directory("destination").pipe(
      Argument.withDescription("Folder to restore into. It must not exist yet."),
    ),
  },
  Effect.fn("cli.restore")(function* ({ job, id, destination }) {
    yield* configured(
      Effect.gen(function* () {
        const snapshot = yield* (yield* Backup).restore(job, id, destination);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* Console.log(formatRestored(job, snapshot, resolve(destination), now));
      }),
    );
  }),
).pipe(Command.withDescription("Restore a full snapshot into a new non-source directory"));

const secrets = Command.make("secrets").pipe(
  Command.withDescription("Manage backup credentials in the native secret store"),
  Command.withSubcommands([
    Command.make(
      "set",
      {
        name: Argument.Literals("name", secretNames).pipe(
          Argument.withDescription("Which credential to store; its value is asked for next."),
        ),
      },
      Effect.fn("cli.secretsSet")(
        function* ({ name }) {
          const value = yield* secret(`Credential ${name}`, {
            label: "Backup credential required",
          });
          const repeated = yield* secret("Repeat secret", { label: "Confirm backup credential" });
          if (Redacted.value(value) !== Redacted.value(repeated)) {
            return yield* new BackupError({
              message: "Secrets did not match; nothing was stored.",
            });
          }
          yield* configured(
            Effect.gen(function* () {
              yield* (yield* Secrets).set(name, value);
              yield* Console.log(`Stored ${name} in the native credential store.`);
            }),
          );
        },
        Effect.catchTag("PromptUnavailableError", () =>
          Effect.fail(
            new BackupError({
              message:
                "Secret entry requires an interactive terminal. Values are never accepted in arguments or environment variables.",
            }),
          ),
        ),
      ),
    ).pipe(
      Command.withDescription("Interactively store a backup credential without exposing its value"),
    ),
    Command.make(
      "check",
      {},
      Effect.fn("cli.secretsCheck")(function* () {
        yield* configured(
          Effect.gen(function* () {
            const service = yield* Secrets;
            const settings = yield* Settings;
            for (const name of secretNames) {
              if (name === "alert-token" && settings.alert.protocol === "disabled") {
                continue;
              }
              yield* service.get(name);
              yield* Console.log(`${name}: available`);
            }
          }),
        );
      }),
    ).pipe(
      Command.withDescription("Verify required native credentials without printing their values"),
    ),
  ]),
);

const schedule = Command.make(
  "schedule",
  {
    binary: Flag.String("binary").pipe(
      Flag.withDescription("Path of the installed outfitting-manager to run on schedule."),
    ),
    launcher: Flag.String("launcher").pipe(
      Flag.withDescription(
        "Windows only: absolute path to the JScript launcher that starts pwsh without a console window.",
      ),
      Flag.optional,
    ),
  },
  Effect.fn("cli.schedule")(function* ({ binary, launcher }) {
    yield* configured(
      Match.value(process.platform).pipe(
        Match.when("win32", () => scheduledTask(binary, Option.getOrUndefined(launcher))),
        Match.when("linux", () => systemdUnits(binary)),
        Match.orElse(() => launchAgent(binary)),
        Effect.flatMap(Console.log),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Print a LaunchAgent, Task Scheduler XML, or systemd user units for an installed binary; never installs it",
  ),
);

const doctor = Command.make(
  "doctor",
  {},
  Effect.fn("cli.doctor")(function* () {
    yield* configured(
      Effect.gen(function* () {
        const settings = yield* Settings;
        yield* Console.log(
          JSON.stringify(
            {
              platform: process.platform,
              bun: Bun.version,
              hostname: settings.hostname,
              intervalHours: settings.intervalHours,
              repository: settings.profile.repository,
              jobs: settings.jobs,
              jobPolicies: settings.jobPolicies,
              retentionDefaults: settings.profile.forget,
              sources: settings.sources,
              stateDirectory: settings.stateDirectory,
              logDirectory: settings.logDirectory,
              logFile: settings.logFile,
              credentials: settings.credentials,
              scheduleLabel: settings.scheduleLabel,
              alert: settings.alert,
              checkedAt: DateTime.formatIso(yield* DateTime.now),
              accessVerified: false,
              note: "Only Rustic traverses sources. Verify native credentials and source access through the real scheduled executable before cutover.",
            },
            null,
            2,
          ),
        );
      }),
    );
  }),
).pipe(
  Command.withDescription("Show resolved backup configuration without accessing the repository"),
);

export const makeBackupsCommand = () =>
  root.pipe(
    Command.withSubcommands([
      doctor,
      status,
      run,
      due,
      snapshots,
      check,
      restore,
      accept,
      reject,
      maintenance,
      secrets,
      schedule,
    ]),
  );
