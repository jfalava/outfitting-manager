import { Console, DateTime, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure, errorMessage } from "@/errors";
import { runCommand } from "@/process";
import { formatFleet, formatMachineView } from "@/report/display";
import { readFleet } from "@/report/fleet";
import { pushStatus } from "@/report/push";
import { planRefresh, refreshingMessage, refuseRefresh } from "@/report/refresh";
import { measureSections, SECTIONS, warnFailures } from "@/report/report";
import { resolveLockfileCredentials } from "@/sync";
import { acceptForwardedCredentials } from "@/sync/keychain";
import { removeMachine } from "@/sync/remove";
import { ui } from "@/ui";

import packageJson from "../../package.json" with { type: "json" };

const json = (value: unknown) => JSON.stringify(value, null, 2);

const pushMeasured = (sections: Parameters<typeof pushStatus>[0], takeOver: boolean) =>
  Effect.gen(function* () {
    const result = yield* pushStatus(sections, { takeOver });
    if (result.status === "unconfigured") {
      return yield* new CliFailure({
        message:
          "Sync is not configured, so the status was only saved locally. Run 'outfitting-manager sync configure worker' and 'sync configure token'.",
      });
    }
    const { accepted, ignored } = result.response;
    const kept = ignored.length === 0 ? "" : `; the Worker already had newer ${ignored.join(", ")}`;
    return ui.success(
      `Reported ${result.machine}: ${accepted.length === 0 ? "nothing new" : accepted.join(", ")}${kept}.`,
    );
  });

export const reportCommand = Command.make(
  "report",
  {
    push: Flag.Boolean("push").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Send the status to the sync Worker, where `fleet show` reads it."),
    ),
    json: Flag.Boolean("json").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the measured sections as JSON."),
    ),
    noRefresh: Flag.Boolean("no-refresh").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Read only what is on this machine: skip brew update, git fetch and building the newest Nix lock.",
      ),
    ),
    takeOver: Flag.Boolean("take-over").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "With --push, reclaim this machine ID from the machine that holds it, such as after a reinstall.",
      ),
    ),
    credentialsStdin: Flag.Boolean("credentials-stdin").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "With --push, read the sync Worker URL and API token from standard input, one per line, instead of the OS keychain. fleet refresh sends them to Windows machines.",
      ),
    ),
  },
  Effect.fn("cli.report")(function* ({
    push,
    json: asJson,
    noRefresh,
    takeOver,
    credentialsStdin,
  }) {
    if (takeOver && !push) {
      return yield* new CliFailure({ message: "--take-over only applies with --push." });
    }
    if (credentialsStdin) {
      if (!push) {
        return yield* new CliFailure({ message: "--credentials-stdin only applies with --push." });
      }
      const input = yield* tryPromise(() => Bun.stdin.text());
      yield* Effect.try({
        try: () => acceptForwardedCredentials(input),
        catch: (error) => new CliFailure({ message: errorMessage(error) }),
      });
    }
    const { machineId: machine } = yield* tryPromise(() => loadConfig());
    const { sections, failures } = yield* measureSections(SECTIONS, {
      refresh: !noRefresh,
      publish: push,
    });
    yield* warnFailures(failures);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* Console.log(
      asJson
        ? json({ machine, sections })
        : formatMachineView({ machine, sections, cliVersion: packageJson.version }, now).join("\n"),
    );
    if (push) {
      const outcome = yield* pushMeasured(sections, takeOver);
      // Keep stdout pure JSON when it is being parsed.
      yield* asJson ? Console.error(outcome) : Console.log(outcome);
    }
  }),
).pipe(
  Command.withDescription(
    "Measure this machine's status: source checkout, NixOS system, programs to restart, backups, Nix inputs, config commits not applied, outdated Homebrew and Bun packages, and private fonts. --push sends it to the sync Worker.",
  ),
);

const fleetJsonFlag = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription(
    "Print every machine's status and what fleet compared, as JSON; apps read this.",
  ),
);

/** When `machine` last reported its machine section, or 0 if never. */
const lastReported = (
  fleet: {
    machines: ReadonlyArray<{ machine: string; sections: Record<string, { measured_at: number }> }>;
  },
  machine: string,
) => fleet.machines.find((entry) => entry.machine === machine)?.sections.machine?.measured_at ?? 0;

/** Ask `machine` to report over SSH, or report here when it is this machine. */
const askToReport = (
  machine: string,
  target: string | undefined,
  refresh: boolean,
  asJson: boolean,
) =>
  Effect.gen(function* () {
    const config = yield* tryPromise(() => loadConfig());
    const fleet = yield* readFleet;
    if (machine === config.machineId) {
      const { sections, failures } = yield* measureSections(SECTIONS, { refresh, publish: true });
      yield* warnFailures(failures);
      yield* pushMeasured(sections, false);
      return fleet;
    }
    const refused = refuseRefresh(machine, fleet.machines);
    if (refused !== undefined) {
      return yield* new CliFailure({ message: refused });
    }
    const entry = fleet.machines.find((candidate) => candidate.machine === machine)!;
    const plan = yield* Effect.try({
      try: () => planRefresh(entry, config, { target, refresh }),
      catch: (error) => new CliFailure({ message: errorMessage(error) }),
    });
    const heading = ui.heading(refreshingMessage(machine, plan.target));
    // Keep stdout pure JSON when it is being parsed.
    yield* asJson ? Console.error(heading) : Console.log(heading);
    // Every machine shares one token, so a machine that cannot read its own keychain over SSH
    // gets this one's, through ssh's stdin rather than a command line or a file.
    const input = plan.forwardCredentials
      ? yield* Effect.map(
          resolveLockfileCredentials,
          ({ workerUrl, token }) => `${workerUrl}\n${token}\n`,
        )
      : undefined;
    // The remote report's own view repeats what this command prints after it, so keep its
    // stdout for diagnosing a failure and stream its stderr (progress, warnings, ssh errors).
    const ssh = yield* tryPromise(() =>
      runCommand("ssh", plan.args, {
        inherit: false,
        input,
        onStderrLine: (line) => process.stderr.write(`${line}\n`),
      }),
    );
    if (ssh.code !== 0) {
      if (ssh.stdout.trim() !== "") {
        yield* Console.error(ssh.stdout.trimEnd());
      }
      return yield* new CliFailure({
        message: `ssh ${plan.target} failed (exit ${ssh.code}). Check that this machine can reach it with ssh -o BatchMode=yes ${plan.target}, or set its target with --target or [fleet.targets] in config.toml.`,
      });
    }
    return fleet;
  });

const refreshCommand = Command.make(
  "refresh",
  {
    machine: Argument.String("machine").pipe(
      Argument.withDescription("Machine ID, as fleet lists it."),
    ),
    target: Flag.String("target").pipe(
      Flag.optional,
      Flag.withDescription(
        "SSH target such as user@host. Defaults to [fleet.targets] in config.toml, then the machine's Tailscale name.",
      ),
    ),
    noRefresh: Flag.Boolean("no-refresh").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Have the machine read only local state, as report --no-refresh."),
    ),
    json: fleetJsonFlag,
  },
  Effect.fn("cli.fleet.refresh")(function* ({ machine, target, noRefresh, json: asJson }) {
    const before = yield* askToReport(machine, Option.getOrUndefined(target), !noRefresh, asJson);
    const after = yield* readFleet;
    if (lastReported(after, machine) <= lastReported(before, machine)) {
      return yield* new CliFailure({
        message: `${machine} did not send a new report. Check that the SSH target is that machine and that its sync Worker is configured.`,
      });
    }
    const machines = after.machines.filter((entry) => entry.machine === machine);
    if (asJson) {
      return yield* Console.log(json({ machines }));
    }
    yield* Console.log(formatFleet({ machines }, DateTime.toEpochMillis(yield* DateTime.now)));
  }),
).pipe(
  Command.withDescription(
    "Ask a machine to measure itself and report, over SSH in batch mode, then show its new status.",
  ),
);

const showCommand = Command.make(
  "show",
  { json: fleetJsonFlag },
  Effect.fn("cli.fleet.show")(function* ({ json: asJson }) {
    const fleet = yield* readFleet;
    if (asJson) {
      return yield* Console.log(json(fleet));
    }
    yield* Console.log(formatFleet(fleet, DateTime.toEpochMillis(yield* DateTime.now)));
  }),
).pipe(
  Command.withDescription(
    "Show every machine's last reported status from the sync Worker, with how long ago each part was measured, comparing Nix locks and private fonts with the newest ones.",
  ),
);

const removeCommand = Command.make(
  "remove",
  {
    machine: Argument.String("machine").pipe(
      Argument.withDescription("Machine ID, as fleet lists it."),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Remove it without asking."),
    ),
  },
  removeMachine,
).pipe(
  Command.withDescription(
    "Remove a machine that is gone: its status, and its lockfiles with their history.",
  ),
);

export const fleetCommand = Command.make("fleet").pipe(
  Command.withDescription(
    "Show what every machine last reported, ask one to report again over SSH, or remove one.",
  ),
  Command.withSubcommands([showCommand, refreshCommand, removeCommand]),
);
