import { DateTime } from "effect";
import { expect, test } from "vitest";

import type { JobState } from "@/backups/model";
import { makeNixosRootCommand } from "@/cli/nixos";
import { commandNodes, runnable } from "@/tui/command-tree";
import { heldBackups, suggestionsFor } from "@/tui/suggestions";

test("these fields offer values to pick; a renamed option must not lose its list", () => {
  const offered = runnable(commandNodes(makeNixosRootCommand("1.0.0"))).flatMap((node) =>
    node.fields
      .filter((field) => suggestionsFor(node, field, new Map()) !== undefined)
      .map((field) => `${node.path} ${field.label}`),
  );
  expect(offered.filter((name) => !name.endsWith(" --profile"))).toEqual([
    "backups run --job",
    "backups snapshots --job",
    "backups restore job",
    "backups restore snapshot-id",
    "backups accept job",
    "backups accept snapshot-id",
    "backups reject job",
    "backups reject snapshot-id",
    "nix rollback --generation",
    "sync push kind",
    "sync pull kind",
    "sync history kind",
    "fleet refresh machine",
    "fleet remove machine",
  ]);
  expect(offered).toEqual(
    expect.arrayContaining(["init --profile", "backups status --profile", "nix switch --profile"]),
  );
});

test("only a backup that waits for review is offered to accept or reject", () => {
  const anchor = (letter: string, files: number) => ({
    id: letter.repeat(64),
    tree: "f".repeat(64),
    files,
    bytes: files * 1024 ** 2,
  });
  const state = (job: string, outcome: JobState["outcome"]): JobState => ({
    version: 1,
    repository: "repository",
    hostname: "host",
    job,
    startedAt: DateTime.makeUnsafe("2026-12-22T12:00:00Z"),
    outcome,
    current: anchor("a", 1500),
    // An accepted backup keeps its candidate too.
    candidate: anchor("b", 20),
    knownIds: [],
  });
  expect(
    heldBackups([state("documents", "accepted-changed"), state("photos", "review-required")]),
  ).toEqual([
    { job: "photos", id: "b".repeat(64), note: "20 files, 20.0 MiB, was 1,500 files, 1.5 GiB" },
  ]);
});
