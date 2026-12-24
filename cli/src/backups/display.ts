import { DateTime } from "effect";

import { reviewCommands } from "@/backups/backup";
import type { MaintenanceResult } from "@/backups/backup";
import type { JobState, SnapshotMetadata } from "@/backups/model";
import { formatAge } from "@/report/display";
import { ui } from "@/ui";
import { formatBytes } from "@/update/nix/progress";

export const age = (now: number, time: DateTime.Utc) =>
  formatAge(now - DateTime.toEpochMillis(time));
export const size = (of: { readonly files: number; readonly bytes: number }) =>
  `${of.files.toLocaleString("en-US")} file${of.files === 1 ? "" : "s"}, ${formatBytes(of.bytes)}`;

const lastBackup = (state: JobState | undefined, now: number) =>
  state?.acceptedAt === undefined ? "no backup yet" : `last backup ${age(now, state.acceptedAt)}`;

/** The start of a snapshot ID; `backups snapshots` prints it whole. */
const shortId = (id: string) => ui.hash(id.slice(0, 8));

const details = (parts: ReadonlyArray<string | undefined>) =>
  parts.flatMap((part) => (part === undefined ? [] : [ui.muted(" · ") + part])).join("");

/** Rustic's error without its progress notes, which bury the reason; its log file keeps them. */
const withoutInfo = (error: string) => error.replaceAll(/\[INFO\][^\n]*(?:\n|$)/g, "").trim();

/** What a run did for one job. `command` starts the commands that settle a held backup. */
function formatJobResult(state: JobState, command: string, now: number): string {
  const { job, outcome, error, candidate, current } = state;
  const files = current === undefined ? undefined : size(current);
  switch (outcome) {
    case "accepted-changed":
      return ui.success(
        `${ui.key(job)} backed up${details([files, current === undefined ? undefined : `snapshot ${shortId(current.id)}`])}`,
      );
    case "accepted-unchanged":
      return ui.success(
        `${ui.key(job)} has not changed, so no snapshot was added${details([files])}`,
      );
    case "review-required":
      return ui.warning(
        [
          `${ui.key(job)} is on hold until you accept or reject its new backup.`,
          error,
          candidate === undefined
            ? undefined
            : `It has ${size(candidate)}${files === undefined ? "" : `; the last accepted one has ${files}`}.`,
          ...reviewCommands(state, command),
        ]
          .filter((line) => line !== undefined)
          .join("\n"),
      );
    case "failed":
      return ui.error(
        `${ui.key(job)} failed: ${withoutInfo(error ?? "no reason was recorded")}\n${ui.muted(lastBackup(state, now))}`,
      );
    case "rejected":
      return ui.info(
        `${ui.key(job)}: you rejected its new backup, so it backs up again in its next scheduled slot\n${ui.muted(lastBackup(state, now))}`,
      );
    default:
      return ui.info(
        `${ui.key(job)} started ${age(now, state.startedAt)} and has not finished\n${ui.muted(lastBackup(state, now))}`,
      );
  }
}

/** What `backups run` and `run-due` print when they ran a job or found one held. */
export const formatRun = (states: ReadonlyArray<JobState>, command: string, now: number) =>
  states.map((state) => formatJobResult(state, command, now)).join("\n");

/** What `backups status` prints: how each configured job stands on this machine. */
export const formatStatus = (
  jobs: ReadonlyArray<string>,
  states: ReadonlyArray<JobState>,
  command: string,
  now: number,
) =>
  jobs
    .map((job) => {
      const state = states.find((candidate) => candidate.job === job);
      if (state === undefined) {
        return ui.info(`${ui.key(job)}: no backup yet`);
      }
      const { current, outcome } = state;
      return outcome === "accepted-changed" || outcome === "accepted-unchanged"
        ? ui.success(
            `${ui.key(job)}: ${lastBackup(state, now)}${details(current === undefined ? [] : [size(current), `snapshot ${shortId(current.id)}`])}`,
          )
        : formatJobResult(state, command, now);
    })
    .join("\n");

/**
 * What they print when no job ran. `skipped` jobs are still due: a program that their policy
 * names was running.
 */
export function formatNothingRan(
  jobs: ReadonlyArray<{ job: string; state: JobState | undefined; skipped: boolean }>,
  now: number,
): string {
  return [
    jobs.some(({ skipped }) => skipped) ? "No backup ran." : "No backup is due.",
    ...jobs.map(({ job, state, skipped }) =>
      ui.muted(`  ${job}: ${lastBackup(state, now)}${skipped ? ", skipped for now" : ""}`),
    ),
  ].join("\n");
}

/** What `backups accept` prints: the held backup is now the job's last good one. */
export const formatAccepted = ({ job, current }: JobState) =>
  [
    ui.success(
      `Accepted the new backup of ${ui.key(job)}${details(current === undefined ? [] : [size(current), `snapshot ${shortId(current.id)}`])}`,
    ),
    ui.muted("  Later backups are compared with this one."),
  ].join("\n");

/** What `backups reject` prints: the job keeps its last good backup. */
export const formatRejected = (state: JobState, now: number) =>
  [
    ui.success(`Rejected the new backup of ${ui.key(state.job)}`),
    ui.muted(`  ${lastBackup(state, now)} · backs up again in its next scheduled slot`),
  ].join("\n");

export function formatRestored(
  job: string,
  { id, summary, time }: SnapshotMetadata,
  destination: string,
  now: number,
): string {
  const facts = [
    summary === undefined
      ? undefined
      : size({ files: summary.total_files_processed, bytes: summary.total_bytes_processed }),
    `backed up ${age(now, time)}`,
    id === undefined ? undefined : `snapshot ${id.slice(0, 8)}`,
  ];
  return [
    ui.success(`Restored ${ui.key(job)} to ${ui.key(destination)}`),
    ui.muted(`  ${facts.filter((fact) => fact !== undefined).join(" · ")}`),
    "  The files keep their original path inside it. Compare them before you rely on this backup.",
  ].join("\n");
}

const localTime = DateTime.formatLocal({ locale: "sv-SE", dateStyle: "short", timeStyle: "short" });

/** Snapshots under their job, newest first, with the whole IDs that `backups restore` takes. */
function snapshotsByJob(
  snapshots: ReadonlyArray<SnapshotMetadata>,
  hostname: string,
  now: number,
): string {
  // This machine's jobs first, then those of other hosts that share the repository.
  const ordered = [
    ...snapshots.filter((snapshot) => snapshot.hostname === hostname),
    ...snapshots.filter((snapshot) => snapshot.hostname !== hostname),
  ];
  const groups = Map.groupBy(ordered, ({ tags, hostname: host }) => {
    const job = tags.length === 0 ? "No job" : tags.join(", ");
    return host === hostname ? job : `${job} on ${host}`;
  });
  return [...groups]
    .flatMap(([job, group]) => [
      ui.heading(job),
      ...group
        .toSorted((left, right) => DateTime.Order(right.time, left.time))
        .flatMap(({ id, summary, time }) => [
          `  ${localTime(time)}${details([
            age(now, time),
            summary === undefined
              ? undefined
              : size({
                  files: summary.total_files_processed,
                  bytes: summary.total_bytes_processed,
                }),
          ])}`,
          `    ${ui.hash(id ?? "no ID")}`,
        ]),
    ])
    .join("\n");
}

export const formatSnapshots = (
  snapshots: ReadonlyArray<SnapshotMetadata>,
  { job, hostname }: { job: string | undefined; hostname: string },
  now: number,
) =>
  snapshots.length === 0
    ? ui.muted(
        job === undefined
          ? "The repository has no snapshots yet."
          : `The repository has no snapshots of ${job} from this machine yet.`,
      )
    : snapshotsByJob(snapshots, hostname, now);

const count = (snapshots: ReadonlyArray<SnapshotMetadata>) =>
  `${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}`;

/** What `backups maintenance` deleted, or would delete with `--apply`. */
export function formatMaintenance(
  { removed, unrecorded }: MaintenanceResult,
  { applied, command, hostname }: { applied: boolean; command: string; hostname: string },
  now: number,
): string {
  const list = removed.length === 0 ? [] : [snapshotsByJob(removed, hostname, now)];
  if (applied) {
    const deleted =
      removed.length === 0 ? "No snapshot was old enough to delete" : `Deleted ${count(removed)}`;
    return [ui.success(`${deleted}; pruned unused data.`), ...list].join("\n");
  }
  if (removed.length === 0) {
    return "Preview: no snapshot is old enough to delete.";
  }
  return [
    `Preview: ${count(removed)} would be deleted. Nothing has changed.`,
    ...list,
    ...(unrecorded === 0
      ? []
      : [
          `${unrecorded} snapshot${unrecorded === 1 ? " has" : "s have"} no receipt on this machine, so --apply needs --acknowledge-history.`,
          `List all snapshots: ${command} snapshots`,
        ]),
    `Delete and prune: ${command} maintenance --apply${unrecorded === 0 ? "" : " --acknowledge-history"}`,
  ].join("\n");
}
