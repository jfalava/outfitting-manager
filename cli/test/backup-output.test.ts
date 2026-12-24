import { stripVTControlCharacters } from "node:util";

import { DateTime } from "effect";
import { expect, test } from "vitest";

import { formatNothingRan, formatRun } from "@/backups/display";
import type { JobState } from "@/backups/model";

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

test("a due job that was skipped is not reported as not due", () => {
  const nothing = (skipped: boolean) =>
    stripVTControlCharacters(
      formatNothingRan([{ job: "documents", state: state("failed", accepted), skipped }], NOW),
    );
  expect(nothing(false)).toBe("No backup is due.\n  documents: last backup 3h ago");
  expect(nothing(true)).toBe("No backup ran.\n  documents: last backup 3h ago, skipped for now");
});
