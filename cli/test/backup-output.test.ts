import { stripVTControlCharacters } from "node:util";

import { DateTime } from "effect";
import { expect, test } from "vitest";

import {
  formatMaintenance,
  formatNothingRan,
  formatRun,
  formatSnapshots,
  formatStatus,
} from "@/backups/display";
import type { JobState, SnapshotMetadata } from "@/backups/model";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const COMMAND = "outfitting-manager backups --profile fixture";

const anchor = (letter: string, files: number) => ({
  id: letter.repeat(64),
  tree: "f".repeat(64),
  files,
  bytes: files * 1024 ** 2,
});
const state = (outcome: JobState["outcome"], extra: Partial<JobState> = {}): JobState => ({
  version: 1,
  repository: "repository",
  hostname: "host",
  job: "documents",
  startedAt: DateTime.makeUnsafe(NOW),
  outcome,
  knownIds: [],
  ...extra,
});
const accepted = { acceptedAt: DateTime.makeUnsafe(NOW - 3 * HOUR), current: anchor("a", 1500) };
const run = (of: JobState) => stripVTControlCharacters(formatRun([of], COMMAND, NOW));

test("a held backup shows both sizes and the whole commands that settle it", () => {
  const text = run(state("review-required", { ...accepted, candidate: anchor("b", 1) }));
  expect(text).toContain("1 file, 1.0 MiB; the last accepted one has 1,500 files, 1.5 GiB");
  expect(text).toContain(`${COMMAND} accept documents ${"b".repeat(64)}`);
  expect(text).toContain(`${COMMAND} reject documents ${"b".repeat(64)}`);
});

test("a failed backup gives the reason and how old the last good one is", () => {
  const error =
    "rustic backup exited 1: [INFO] rustic 0.12.0\n[INFO] using cache\n[ERROR] connection refused\n";
  expect(run(state("failed", { ...accepted, error }))).toMatch(
    /documents failed: rustic backup exited 1: \[ERROR\] connection refused\n +last backup 3h ago$/,
  );
  expect(run(state("failed", { error }))).toMatch(/no backup yet$/);
});

test("status shows every configured job, also one that never ran or never finished", () => {
  const text = stripVTControlCharacters(
    formatStatus(
      ["documents", "photos", "notes", "music"],
      [
        state("running", { ...accepted, job: "photos" }),
        state("rejected", { ...accepted, job: "music" }),
        state("accepted-unchanged", { ...accepted, startedAt: DateTime.makeUnsafe(NOW) }),
      ],
      COMMAND,
      NOW,
    ),
  );
  expect(text).toMatch(
    /^. documents: last backup 3h ago · 1,500 files, 1\.5 GiB · snapshot a{8}$/m,
  );
  expect(text).toMatch(/photos started just now and has not finished\n +last backup 3h ago$/m);
  expect(text).toMatch(/notes: no backup yet$/m);
  expect(text).toMatch(/music: you rejected its new backup, .*\n +last backup 3h ago$/);
});

test("a due job that was skipped is not reported as not due", () => {
  const nothing = (skipped: boolean) =>
    stripVTControlCharacters(
      formatNothingRan([{ job: "documents", state: state("failed", accepted), skipped }], NOW),
    );
  expect(nothing(false)).toBe("No backup is due.\n  documents: last backup 3h ago");
  expect(nothing(true)).toBe("No backup ran.\n  documents: last backup 3h ago, skipped for now");
});

const snapshot = (letter: string, hours: number, extra: Partial<SnapshotMetadata> = {}) => ({
  id: letter.repeat(64),
  tree: "f".repeat(64),
  hostname: "host",
  paths: ["/documents"],
  tags: ["documents"],
  time: DateTime.makeUnsafe(NOW - hours * HOUR),
  ...extra,
});

test("snapshots list whole IDs, newest first, and keep another host's apart", () => {
  const text = stripVTControlCharacters(
    formatSnapshots(
      [snapshot("b", 5, { hostname: "laptop" }), snapshot("a", 9), snapshot("c", 2)],
      { job: undefined, hostname: "host" },
      NOW,
    ),
  );
  expect(text.split("\n").filter((line) => !/ago/.test(line))).toEqual([
    "documents",
    `    ${"c".repeat(64)}`,
    `    ${"a".repeat(64)}`,
    "documents on laptop",
    `    ${"b".repeat(64)}`,
  ]);
});

test("maintenance says whether its snapshots are gone, and suggests a command that works", () => {
  const text = (applied: boolean, unrecorded = 0) =>
    stripVTControlCharacters(
      formatMaintenance(
        { removed: [snapshot("a", 9)], unrecorded },
        { applied, command: COMMAND, hostname: "host" },
        NOW,
      ),
    );
  expect(text(false)).toMatch(/^Preview: 1 snapshot would be deleted\. Nothing has changed\./);
  expect(text(false)).toMatch(/fixture maintenance --apply$/);
  expect(text(false, 2)).toMatch(/fixture maintenance --apply --acknowledge-history$/);
  expect(text(true)).toMatch(/Deleted 1 snapshot; pruned unused data\./);
  expect(text(true)).toContain("a".repeat(64));
  expect(text(true)).not.toContain("--apply");
});
