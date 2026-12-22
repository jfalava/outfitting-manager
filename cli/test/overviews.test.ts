import type { FleetMachine } from "@outfitting/contract";
import { DateTime } from "effect";
import { describe, expect, test } from "vitest";

import type { JobState } from "@/backups/model";
import { makeMacosRootCommand } from "@/cli";
import { makeLinuxRootCommand } from "@/cli/linux";
import { makeNixosRootCommand } from "@/cli/nixos";
import { makeWindowsRootCommand } from "@/cli/windows";
import { commandNodes, runnable } from "@/tui/command-tree";
import { backupsOverview, fleetOverview } from "@/tui/overviews";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const HOUR = 3_600_000;

function machine(name: string, sections: Record<string, FleetMachine["sections"][string]["data"]>) {
  const stored = (data: FleetMachine["sections"][string]["data"]) => ({
    measured_at: NOW - HOUR,
    received_at: NOW - HOUR,
    schema: 1,
    cli_version: "1.0.0",
    data,
  });
  return {
    machine: name,
    sections: Object.fromEntries(
      Object.entries(sections).map(([section, data]) => [section, stored(data)]),
    ),
    comparison_errors: {},
  };
}

const cf = { name: "cf", installed: "1.0.0", latest: "1.1.0" };
const fleet = fleetOverview(
  {
    machines: [
      machine("busy", { bun: { packages: [cf] }, scoop: { packages: [cf], fetched: true } }),
      machine("calm", { bun: { packages: [] } }),
    ],
  },
  NOW,
);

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
  startedAt: DateTime.makeUnsafe(NOW - HOUR),
  acceptedAt: DateTime.makeUnsafe(NOW - 3 * HOUR),
  outcome,
  current: anchor("a", 1500),
  // An accepted backup keeps its candidate too.
  candidate: anchor("b", 20),
  knownIds: [],
});
const backups = backupsOverview(
  "laptop",
  ["documents", "photos", "music"],
  [state("photos", "review-required"), state("documents", "accepted-changed")],
  NOW,
);

test("a machine's row names what needs attention, and says so when nothing does", () => {
  expect(fleet.rows.map(({ name, summary, warns }) => ({ name, summary, warns }))).toEqual([
    { name: "busy", summary: "Scoop, Bun globals", warns: true },
    { name: "calm", summary: "nothing to do", warns: false },
  ]);
});

describe("backups", () => {
  test("every job of the profile has a row, also one that never ran here", () => {
    expect(backups.rows.map(({ name, summary, warns }) => ({ name, summary, warns }))).toEqual([
      { name: "documents", summary: "accepted-changed", warns: false },
      { name: "photos", summary: "review-required", warns: true },
      { name: "music", summary: "no backup yet", warns: false },
    ]);
  });

  test("only a held backup can be accepted or rejected, and by its own snapshot", () => {
    const review = { job: "photos", "snapshot-id": "b".repeat(64) };
    expect(
      backups.rows.flatMap(({ shortcuts }) =>
        shortcuts
          .filter(({ values }) => "snapshot-id" in values)
          .map(({ command, values }) => ({ command, values })),
      ),
    ).toEqual([
      { command: "backups accept", values: review },
      { command: "backups reject", values: review },
    ]);
  });
});

test.each([
  ["macos", makeMacosRootCommand],
  ["linux", makeLinuxRootCommand],
  ["nixos", makeNixosRootCommand],
  ["windows", makeWindowsRootCommand],
])("on %s every key opens a form that has the fields it fills in", (_platform, makeRoot) => {
  const commands = runnable(commandNodes(makeRoot("1.0.0")));
  for (const { command, values } of [...fleet.rows, ...backups.rows].flatMap(
    ({ shortcuts }) => shortcuts,
  )) {
    const fields = commands.find(({ path }) => path === command)?.fields.map(({ label }) => label);
    expect(fields, command).toEqual(expect.arrayContaining(Object.keys(values)));
  }
});
