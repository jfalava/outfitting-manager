import type { FleetResponse } from "@outfitting/contract";
import { DateTime, Effect } from "effect";

import { Backup } from "@/backups/backup";
import { age, size } from "@/backups/display";
import { backupLive } from "@/backups/live";
import type { JobState } from "@/backups/model";
import { Settings } from "@/backups/settings";
import { aboutMachine, fleetView, machineReport, NO_MACHINES } from "@/report/display";
import type { ReportLine } from "@/report/display";
import { readFleet } from "@/report/fleet";
import { savedCredentials, SyncCredentials } from "@/sync/keychain";
import { heldBackups } from "@/tui/suggestions";

/** A key that opens a command's form with values filled in. It never runs the command. */
export interface Shortcut {
  readonly key: string;
  readonly label: string;
  /** The command's path, such as `backups accept`. */
  readonly command: string;
  /** Values by field label. */
  readonly values: Readonly<Record<string, string>>;
}

/** One machine or backup job. */
export interface OverviewRow {
  readonly name: string;
  readonly note: string;
  readonly summary: string;
  /** Whether it needs attention. */
  readonly warns: boolean;
  /** Title of the panel with its `detail`. */
  readonly title: string;
  readonly detail: ReadonlyArray<ReportLine>;
  readonly shortcuts: ReadonlyArray<Shortcut>;
}

export interface Overview {
  readonly title: string;
  readonly rows: ReadonlyArray<OverviewRow>;
  /** What to show when there are no rows. */
  readonly empty: string;
}

const joined = (parts: ReadonlyArray<string | undefined>) =>
  parts.filter((part) => part !== undefined && part !== "").join(" · ");

/** Every machine's last report, with what needs attention on each. */
export function fleetOverview({ machines }: FleetResponse, now: number): Overview {
  return {
    title: `Fleet · ${machines.length} machine${machines.length === 1 ? "" : "s"}`,
    empty: NO_MACHINES,
    rows: machines.map((entry): OverviewRow => {
      const report = machineReport(fleetView(entry), now);
      const warnings = new Set(report.lines.flatMap(({ warns }) => warns ?? []));
      return {
        name: report.machine,
        note: joined([report.platform, report.seen]),
        summary: warnings.size === 0 ? "nothing to do" : [...warnings].join(", "),
        warns: warnings.size > 0,
        title: joined([report.machine, aboutMachine(report)]),
        detail: report.lines,
        shortcuts: [
          {
            key: "r",
            label: "refresh over ssh",
            command: "fleet refresh",
            values: { machine: report.machine },
          },
        ],
      };
    }),
  };
}

function backupDetail(state: JobState, held: string | undefined, now: number) {
  const { acceptedAt, current, error, startedAt } = state;
  const accepted = joined([
    current === undefined ? undefined : size(current),
    acceptedAt === undefined ? undefined : age(now, acceptedAt),
  ]);
  const lines: ReportLine[] = [
    { text: `Accepted: ${accepted === "" ? "no backup yet" : accepted}` },
    { text: `Last run: ${age(now, startedAt)}` },
  ];
  if (held !== undefined) {
    lines.push({ text: `Held: ${held}`, warns: "Held" });
  }
  if (error !== undefined) {
    const label = held === undefined ? "Error" : "Review";
    lines.push({ text: `${label}: ${error}`, warns: label });
  }
  return lines;
}

function backupRow(job: string, state: JobState | undefined, now: number): OverviewRow {
  const restore = { key: "s", label: "restore", command: "backups restore", values: { job } };
  const run = {
    key: "b",
    label: "back up now",
    command: "backups run",
    values: { "--job": job },
  };
  if (state === undefined) {
    return {
      name: job,
      note: "",
      summary: "no backup yet",
      warns: false,
      title: job,
      detail: [{ text: "This machine has no record of a backup of this job." }],
      shortcuts: [run, restore],
    };
  }
  const [held] = heldBackups([state]);
  const review = { job, "snapshot-id": held?.id ?? "" };
  return {
    name: job,
    note:
      state.acceptedAt === undefined ? "never accepted" : `accepted ${age(now, state.acceptedAt)}`,
    summary: state.outcome,
    warns: state.outcome === "failed" || state.outcome === "review-required",
    title: job,
    detail: backupDetail(state, held?.note, now),
    // A held job is not backed up again until its backup is accepted or rejected.
    shortcuts:
      held === undefined
        ? [run, restore]
        : [
            { key: "a", label: "accept", command: "backups accept", values: review },
            { key: "x", label: "reject", command: "backups reject", values: review },
            restore,
          ],
  };
}

/** Every job of a backup profile, with its last result on this machine. */
export function backupsOverview(
  profile: string | undefined,
  jobs: ReadonlyArray<string>,
  states: ReadonlyArray<JobState>,
  now: number,
): Overview {
  return {
    title: joined(["Backups", profile]),
    empty: "The backup profile has no jobs.",
    rows: jobs.map((job) =>
      backupRow(
        job,
        states.find((state) => state.job === job),
        now,
      ),
    ),
  };
}

export type OverviewName = "Fleet" | "Backups";

/** The screens beside the command list, by name, and how each one reads its rows. */
export const OVERVIEWS: Readonly<Record<OverviewName, Effect.Effect<Overview, unknown>>> = {
  Fleet: Effect.gen(function* () {
    // `readFleet` asks for missing credentials, which would draw under the screen. Read the saved
    // ones each time: `sync configure` can change them while the screen is open.
    const credentials = yield* savedCredentials;
    const fleet = yield* readFleet.pipe(
      Effect.provideService(SyncCredentials, Effect.succeed(credentials)),
    );
    return fleetOverview(fleet, DateTime.toEpochMillis(yield* DateTime.now));
  }),
  Backups: Effect.gen(function* () {
    const { backupProfile, jobs } = yield* Settings;
    const states = yield* (yield* Backup).status;
    return backupsOverview(
      backupProfile,
      jobs,
      states,
      DateTime.toEpochMillis(yield* DateTime.now),
    );
  }).pipe(Effect.provide(backupLive(undefined))),
};
