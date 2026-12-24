import { DateTime } from "effect";

import { reviewCommands } from "@/backups/backup";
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
    default:
      return ui.info(`${ui.key(job)} is still running.`);
  }
}

/** What `backups run` and `run-due` print when they ran a job or found one held. */
export const formatRun = (states: ReadonlyArray<JobState>, command: string, now: number) =>
  states.map((state) => formatJobResult(state, command, now)).join("\n");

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
