import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { RestartsSection } from "@outfitting/contract";
import { Effect, Exit, Fiber } from "effect";
import type { Schema } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { runCli } from "@/cli/run";
import { fleetCommand } from "@/commands/report";
import { loadConfig } from "@/config";
import type { ManagerConfig } from "@/config";
import { CliFailure } from "@/errors";
import { runCommand, which } from "@/process";
import { measureConfig, recordAppliedConfig } from "@/report/config";
import { formatAge, formatMachineView } from "@/report/display";
import { compareFonts, readFleet } from "@/report/fleet";
import { compareNixLocks, promoteToNewestLock } from "@/report/nix";
import {
  measureWinget,
  parseBrewOutdated,
  parseBunOutdated,
  parseScoopStatus,
} from "@/report/packages";
import { mergeSections, pushStatus } from "@/report/push";
import { planRefresh, refuseRefresh } from "@/report/refresh";
import { reportAfterRun, restartsAndReportAfterRun } from "@/report/report";
import { OVERVIEWS } from "@/tui/overviews";

let root: string;
let saved: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "outfitting-report-"));
  saved = join(root, "outfitting", "status.json");
  vi.stubEnv("XDG_STATE_HOME", root);
  vi.stubEnv("OUTFITTING_STATE_ROOT", join(root, "config"));
  vi.stubEnv("OUTFITTING_CONFIG", "");
  vi.stubEnv("OUTFITTING_MACHINE_ID", "test-box");
  // No keychain in tests: nothing is stored there.
  vi.stubGlobal("Bun", { secrets: { get: async () => null } });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

const configureSync = () => {
  vi.stubEnv("OUTFITTING_SYNC_URL", "https://worker.example");
  vi.stubEnv("OUTFITTING_SYNC_TOKEN", "token");
};

/** A Worker that answers status pushes with `status`, recording each pushed body. */
function worker(status = 200) {
  const bodies: Array<{ sections: Record<string, { measured_at: number }> }> = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    expect(String(input)).toBe("https://worker.example/status/test-box");
    const body = init?.body;
    bodies.push(
      JSON.parse(new TextDecoder().decode(body instanceof Uint8Array ? body : undefined)),
    );
    return status === 200
      ? new Response(JSON.stringify({ accepted: ["machine"], ignored: [] }), {
          headers: { "Content-Type": "application/json" },
        })
      : new Response(JSON.stringify({ error: "unavailable" }), {
          status,
          headers: { "Content-Type": "application/json" },
        });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { bodies, fetchMock };
}

const section = (measuredAt: number, data: string) => ({ measured_at: measuredAt, data });

describe("pushStatus", () => {
  test("keeps the newest measurement of each section, from either side", () => {
    expect(
      mergeSections(
        { machine: section(5, "saved"), backups: section(1, "saved") },
        { machine: section(4, "fresh"), backups: section(2, "fresh"), nix: section(1, "fresh") },
      ),
    ).toEqual({
      machine: section(5, "saved"),
      backups: section(2, "fresh"),
      nix: section(1, "fresh"),
    });
  });

  test("without a configured Worker it saves the sections and sends nothing", async () => {
    const { fetchMock } = worker();
    const result = await Effect.runPromise(pushStatus({ machine: section(1, "a") }));
    expect(result.status).toBe("unconfigured");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(saved, "utf8")).sections).toEqual({
      machine: section(1, "a"),
    });
  });

  test("a section a failed push left behind goes out with the next push", async () => {
    configureSync();
    worker(503);
    await expect(Effect.runPromise(pushStatus({ backups: section(1, "b") }))).rejects.toThrow(
      "unavailable",
    );

    const { bodies } = worker();
    await Effect.runPromise(pushStatus({ machine: section(2, "m") }));
    expect(Object.keys(bodies[0]?.sections ?? {}).toSorted()).toEqual(["backups", "machine"]);
  });

  test("a saved file from an incompatible CLI is replaced, not fatal", async () => {
    configureSync();
    const { bodies } = worker();
    await Effect.runPromise(pushStatus({ machine: section(1, "m") }, { savedPath: saved }));
    await writeFile(saved, "{ not json");
    await Effect.runPromise(pushStatus({ machine: section(2, "m") }, { savedPath: saved }));
    expect(bodies[1]?.sections).toEqual({ machine: section(2, "m") });
  });
});

describe("reportAfterRun", () => {
  test("a failed report only warns, and the command's own result stands", async () => {
    configureSync();
    worker(503);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await Effect.runPromise(Effect.succeed("done").pipe(reportAfterRun()))).toBe("done");
      expect(warn.mock.calls.flat().join("\n")).toContain("Could not report this machine's status");

      const failed = await Effect.runPromiseExit(
        Effect.fail(new CliFailure({ message: "switch failed" })).pipe(reportAfterRun()),
      );
      expect(Exit.isFailure(failed) && String(failed.cause)).toContain("switch failed");
    } finally {
      warn.mockRestore();
    }
  });

  test("a command that fails still reports, and an interrupted one does not", async () => {
    configureSync();
    const { fetchMock } = worker();
    await Effect.runPromiseExit(
      Effect.fail(new CliFailure({ message: "update failed" })).pipe(reportAfterRun()),
    );
    expect(fetchMock).toHaveBeenCalledOnce();

    const fiber = Effect.runFork(Effect.never.pipe(reportAfterRun()));
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test("a command that may replace programs checks them once and reports that check", async () => {
    configureSync();
    const { bodies } = worker();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const restarts: RestartsSection = {
      programs: [{ name: "amp", pid: 200, reason: "program file replaced since start" }],
    };
    const find = vi.fn(async () => restarts);
    try {
      await Effect.runPromise(Effect.void.pipe(restartsAndReportAfterRun([], find)));
    } finally {
      log.mockRestore();
    }
    expect(find).toHaveBeenCalledOnce();
    expect(bodies[0]?.sections["restarts"]).toMatchObject({ data: restarts });
  });

  test("says nothing on a machine without sync configured", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await Effect.runPromise(Effect.void.pipe(reportAfterRun()));
      expect(warn).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});

describe("formatMachineView", () => {
  test("names sections this CLI cannot read instead of hiding them", () => {
    const text = formatMachineView(
      {
        machine: "oci-box",
        sections: {
          machine: section(0, "not a machine section"),
          nix: { measured_at: 0, data: { behind: 3 } },
        },
      },
      0,
    ).join("\n");
    expect(text).toContain("oci-box");
    expect(text).toContain("Newer than this CLI: machine, nix");
  });

  test.each([
    [59_999, "just now"],
    [60_000, "1m ago"],
    [3_599_999, "59m ago"],
    [3_600_000, "1h ago"],
    [48 * 3_600_000 - 1, "47h ago"],
    [48 * 3_600_000, "2d ago"],
  ])("formatAge(%i) is %s", (milliseconds, expected) => {
    expect(formatAge(milliseconds)).toBe(expected);
  });
});

describe("stage 4 parsers and comparisons", () => {
  // Captured from `bun outdated -g` 1.4.5 on oci-box.
  const bunTable = [
    "bun outdated v1.4.5 (a7733435c)",
    "|---------------------------------------------------------|",
    "| Package       | Current       | Update     | Latest     |",
    "|---------------|---------------|------------|------------|",
    "| agent-browser | 0.41.2        | 0.41.2     | 0.45.0     |",
    "|---------------|---------------|------------|------------|",
    "| cf            | 1.0.0-beta.28 | 1.0.0-rc.7 | 1.0.0-rc.7 |",
    "|---------------------------------------------------------|",
  ].join("\n");

  test("reads the Latest column of bun outdated, not Update", () => {
    expect(parseBunOutdated(bunTable)).toEqual([
      { name: "agent-browser", installed: "0.41.2", latest: "0.45.0" },
      { name: "cf", installed: "1.0.0-beta.28", latest: "1.0.0-rc.7" },
    ]);
  });

  test("finds columns by header, so a new column does not shift them", () => {
    const table = [
      "| Package | Workspace | Current | Update | Latest |",
      "|---------|-----------|---------|--------|--------|",
      "| tsx     | root      | 4.0.0   | 4.0.1  | 5.0.0  |",
    ].join("\n");
    expect(parseBunOutdated(table)).toEqual([{ name: "tsx", installed: "4.0.0", latest: "5.0.0" }]);
  });

  test("nothing outdated prints no table", () => {
    expect(parseBunOutdated("bun outdated v1.4.5 (a7733435c)\n")).toEqual([]);
  });

  test("reads outdated and held apps from scoop status, and leaves out apps that are only deprecated", () => {
    // Captured from Scoop 0.6.0 `status --local` with one outdated and one held app; the
    // deprecated app is added in the shape libexec/scoop-status.ps1 gives it.
    const output = JSON.stringify([
      ...JSON.parse(
        '[{"Name":"fakeapp","Installed Version":"1.0.0","Latest Version":"2.0.0","Missing Dependencies":"","Info":""},{"Name":"heldapp","Installed Version":"1.0.0","Latest Version":"2.0.0","Missing Dependencies":"","Info":"Held package"}]',
      ),
      {
        Name: "oldapp",
        "Installed Version": "3.1",
        "Latest Version": "",
        "Missing Dependencies": "",
        Info: "Deprecated",
      },
    ]);
    expect(parseScoopStatus(output)).toEqual([
      { name: "fakeapp", installed: "1.0.0", latest: "2.0.0", pinned: false },
      { name: "heldapp", installed: "1.0.0", latest: "2.0.0", pinned: true },
    ]);
    expect(parseScoopStatus("[]")).toEqual([]);
  });

  test("winget refreshes its sources first, counts unknown versions apart, and names the module it needs", async () => {
    const calls: string[] = [];
    const context = (scriptExit: number, stderr = "") => ({
      platform: "windows" as const,
      config: {} as ManagerConfig,
      refresh: true,
      publish: false,
      which: async (name: string) => name,
      run: async (command: string, args: ReadonlyArray<string>) => {
        calls.push(command === "pwsh.exe" ? "pwsh" : `${command} ${args.join(" ")}`);
        return command === "pwsh.exe"
          ? {
              code: scriptExit,
              stdout:
                '{"packages":[{"name":"Git.Git","installed":"2.56.1","latest":"2.56.1.2"}],"unknown_version":1}',
              stderr,
            }
          : { code: 0, stdout: "", stderr: "" };
      },
    });
    await expect(measureWinget(context(0))).resolves.toEqual({
      packages: [{ name: "Git.Git", installed: "2.56.1", latest: "2.56.1.2" }],
      unknown_version: 1,
      fetched: true,
    });
    expect(calls).toEqual(["winget source update --disable-interactivity", "pwsh"]);
    const shown = (data: Schema.Json) =>
      formatMachineView({ machine: "pc", sections: { winget: { measured_at: 0, data } } }, 0).join(
        "\n",
      );
    const git = { name: "Git.Git", installed: "2.56.1", latest: "2.56.1.2" };
    expect(shown({ packages: [git], unknown_version: 1, fetched: true })).toContain(
      "WinGet: 1 outdated (Git.Git 2.56.1 → 2.56.1.2) · 1 of unknown version",
    );
    const upToDate = shown({ packages: [], unknown_version: 0, fetched: true });
    expect(upToDate).toContain("WinGet: up to date");
    expect(upToDate).not.toContain("unknown");
    await expect(measureWinget(context(3))).rejects.toThrow("Microsoft.WinGet.Client");
    // An elevated session fails unless the module's version is WinGet's; the fix depends on which is older.
    await expect(
      measureWinget(context(4, "WARNING: noise\r\n1.29.280 1.29.380\r\n")),
    ).rejects.toThrow(
      "Microsoft.WinGet.Client 1.29.280 does not match WinGet 1.29.380, which an elevated session such as an SSH login needs; update the module with `Update-PSResource Microsoft.WinGet.Client -Version 1.29.380`",
    );
    await expect(measureWinget(context(4, "1.29.380 1.29.280"))).rejects.toThrow(
      "update WinGet with `winget upgrade Microsoft.AppInstaller`",
    );
    await expect(measureWinget({ ...context(0), platform: "macos" })).resolves.toBeUndefined();
  });

  test("reads brew outdated --json=v2 formulae and casks", () => {
    const output = JSON.stringify({
      formulae: [
        {
          name: "gh",
          installed_versions: ["2.60.0", "2.61.0"],
          current_version: "2.63.0",
          pinned: true,
          pinned_version: "2.61.0",
        },
      ],
      casks: [
        { name: "ghostty", installed_versions: ["1.1"], current_version: "1.2", pinned: false },
      ],
    });
    expect(parseBrewOutdated(output)).toEqual({
      formulae: [{ name: "gh", installed: "2.60.0, 2.61.0", latest: "2.63.0", pinned: true }],
      casks: [{ name: "ghostty", installed: "1.1", latest: "1.2", pinned: false }],
    });
  });

  /** A flake.lock pinning each input to a revision, dated a day apart unless given a date. */
  const lock = (
    pins: Record<string, string | { rev: string; modified: number }>,
    follows: Record<string, string[]> = {},
  ) =>
    JSON.stringify({
      root: "root",
      version: 7,
      nodes: {
        root: {
          inputs: {
            ...Object.fromEntries(Object.keys(pins).map((name) => [name, name])),
            ...follows,
          },
        },
        ...Object.fromEntries(
          Object.entries(pins).map(([name, pin], index) => [
            name,
            {
              locked:
                typeof pin === "string"
                  ? { rev: pin, lastModified: 1_000_000 + index * 86_400 }
                  : { rev: pin.rev, lastModified: pin.modified },
            },
          ]),
        ),
      },
    });

  test("compares root inputs only, and reports inputs the machine's flake lacks or adds", () => {
    const newest = lock({ nixpkgs: "new", home: "same", darwin: "d" }, { follows: ["nixpkgs"] });
    const machine = lock({ nixpkgs: "old", home: "same", tangled: "t" }, { follows: ["nixpkgs"] });
    const comparison = compareNixLocks(machine, newest);
    expect(comparison.inputs).toBe(3);
    expect(comparison.behind.map((input) => [input.input, input.locked, input.newest])).toEqual([
      ["nixpkgs", "old", "new"],
    ]);
    expect(comparison.missing).toEqual(["darwin"]);
    expect(comparison.extra).toEqual(["tangled"]);
  });

  test("an input pinned later than the newest lock is ahead, not behind", () => {
    const day = 86_400;
    const newest = lock({
      nixpkgs: { rev: "n4", modified: 4 * day },
      home: { rev: "h1", modified: 1 * day },
      rex: { rev: "r6", modified: 6 * day },
    });
    const machine = lock({
      // Updated after the newest lock was built.
      nixpkgs: { rev: "n8", modified: 8 * day },
      home: { rev: "h9", modified: 9 * day },
      // Still on an older pin.
      rex: { rev: "r2", modified: 2 * day },
    });
    const comparison = compareNixLocks(machine, newest);
    expect(comparison.behind.map((input) => input.input)).toEqual(["rex"]);
    expect(comparison.ahead).toEqual(["home", "nixpkgs"]);
  });

  test("nix update stores its lock as the fleet's newest only when it is newer", async () => {
    configureSync();
    const day = 86_400;
    const updated = lock({
      nixpkgs: { rev: "n8", modified: 8 * day },
      rex: { rev: "r9", modified: 9 * day },
    });
    const path = join(root, "flake.lock");
    await writeFile(path, updated);
    const etag = (text: string) => `"${createHash("sha256").update(text).digest("hex")}"`;
    /**
     * A Worker storing the fleet's newest lock as `stored` and honoring If-Match, recording what is
     * written. `meanwhile`, when given, is stored by another machine just before the first PUT.
     */
    const fleetLock = (stored: string | undefined, meanwhile?: string) => {
      const writes: string[] = [];
      let current = stored;
      let concurrent = meanwhile;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          expect(String(input)).toBe("https://worker.example/lockfiles/outfitting/nix");
          if (init?.method === "PUT") {
            if (concurrent !== undefined) {
              current = concurrent;
              concurrent = undefined;
            }
            const ifMatch = new Headers(init.headers).get("If-Match");
            if (ifMatch !== null && (current === undefined || ifMatch !== etag(current))) {
              return new Response(JSON.stringify({ error: "stale" }), { status: 412 });
            }
            const body = init.body;
            current = new TextDecoder().decode(body instanceof Uint8Array ? body : undefined);
            writes.push(current);
            return new Response(null, { status: 204 });
          }
          return current === undefined
            ? new Response(JSON.stringify({ error: "not found" }), { status: 404 })
            : new Response(current, { headers: { ETag: etag(current) } });
        }),
      );
      return { writes, stored: () => current };
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const older = fleetLock(
        lock({ nixpkgs: { rev: "n4", modified: 4 * day }, rex: { rev: "r9", modified: 9 * day } }),
      );
      await Effect.runPromise(promoteToNewestLock(path));
      expect(older.writes).toEqual([updated]);

      // The stored lock is later on one input: another machine updated since.
      const laterLock = lock({
        nixpkgs: { rev: "n4", modified: 4 * day },
        rex: { rev: "r10", modified: 10 * day },
      });
      const later = fleetLock(laterLock);
      await Effect.runPromise(promoteToNewestLock(path));
      expect(later.writes).toEqual([]);

      const none = fleetLock(undefined);
      await Effect.runPromise(promoteToNewestLock(path));
      expect(none.writes).toEqual([updated]);

      // Another machine stores a later lock between the read and the write: it is kept.
      const racedByLater = fleetLock(
        lock({ nixpkgs: { rev: "n4", modified: 4 * day }, rex: { rev: "r9", modified: 9 * day } }),
        laterLock,
      );
      await Effect.runPromise(promoteToNewestLock(path));
      expect(racedByLater.writes).toEqual([]);
      expect(racedByLater.stored()).toBe(laterLock);

      // An older one stored meanwhile is compared again and replaced.
      const racedByOlder = fleetLock(
        lock({ nixpkgs: { rev: "n4", modified: 4 * day }, rex: { rev: "r9", modified: 9 * day } }),
        lock({ nixpkgs: { rev: "n6", modified: 6 * day }, rex: { rev: "r9", modified: 9 * day } }),
      );
      await Effect.runPromise(promoteToNewestLock(path));
      expect(racedByOlder.writes).toEqual([updated]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  test("installed fonts are matched to the inventory by PostScript name, not path", () => {
    const inventory = {
      format: "outfitting-private-fonts-inventory-v1",
      archive: { key: "releases/fonts.tar.gz", sha256: "a".repeat(64), size: 1 },
      faces: ["bold", "regular"].map((style) => ({
        family: "Inter",
        style,
        postscriptName: `Inter-${style}`,
        path: `fonts/inter/inter-${style}.otf`,
      })),
    } as const;
    expect(compareFonts(["Inter-bold", "inter/inter-regular.otf"], inventory)).toEqual({
      faces: 2,
      missing: ["Inter-regular"],
    });
  });

  test("fleet shows how far behind each Nix input is", () => {
    const text = formatMachineView(
      {
        machine: "jfa-mac-mini",
        sections: {
          nix: {
            measured_at: 0,
            data: { flake: "macos", lock_kind: "nix", newest_lock_pushed: false },
          },
        },
        nix: {
          inputs: 5,
          behind: [
            {
              input: "nixpkgs",
              locked: "old",
              newest: "new",
              locked_modified: 0,
              newest_modified: 3 * 86_400,
            },
          ],
          ahead: ["rex"],
          missing: [],
          extra: [],
        },
      },
      0,
    ).join("\n");
    expect(text).toContain(
      "Nix: 1 of 5 inputs behind the newest lock (nixpkgs 3d); 1 newer than the newest lock (rex)",
    );
  });
});

describe("readFleet", () => {
  /** A Worker with one machine reporting `sections`, a newest lock, and a failing font inventory. */
  const fleetWorker = (sections: Record<string, Schema.Json>) => {
    configureSync();
    const flakeLock = JSON.stringify({ root: "root", nodes: { root: {} } });
    const answers: Record<string, () => Response> = {
      "/status": () =>
        Response.json({
          machines: [
            {
              machine: "box",
              sections: Object.fromEntries(
                Object.entries(sections).map(([name, data]) => [
                  name,
                  { measured_at: 1, received_at: 1, schema: 1, cli_version: "1", data },
                ]),
              ),
            },
          ],
        }),
      "/lockfiles/outfitting/nix": () => new Response(flakeLock),
      "/lockfiles/box/nix": () => new Response(flakeLock),
      "/lockfiles/outfitting/private-fonts": () =>
        Response.json({ error: "inventory down" }, { status: 500 }),
    };
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const { pathname } = new URL(String(input));
      requested.push(pathname);
      return answers[pathname]?.() ?? Response.json({ error: "not found" }, { status: 404 });
    });
    return requested;
  };

  test("compares locks and ignores a failed font inventory when no machine reports fonts", async () => {
    const requested = fleetWorker({
      nix: { flake: "nixos", lock_kind: "nix", newest_lock_pushed: false },
    });
    const { machines } = await Effect.runPromise(readFleet);
    expect(machines).toMatchObject([
      { machine: "box", nix: { inputs: 0, behind: [] }, comparison_errors: {} },
    ]);
    expect(requested.at(-1)).toBe("/lockfiles/box/nix");
  });

  test("fails on a failed font inventory when a machine reports fonts", async () => {
    fleetWorker({ fonts: { postscript_names: [], unreadable: 0 } });
    await expect(Effect.runPromise(readFleet)).rejects.toThrow("inventory down");
  });

  // On macOS every read can open a Keychain dialog, and one `fleet show` sends four requests here.
  describe("with credentials in the OS store", () => {
    const store = () => {
      const requested = fleetWorker({
        nix: { flake: "nixos", lock_kind: "nix", newest_lock_pushed: false },
      });
      vi.stubEnv("OUTFITTING_SYNC_URL", undefined);
      vi.stubEnv("OUTFITTING_SYNC_TOKEN", undefined);
      vi.stubEnv("AMP_ORB", undefined);
      const reads: string[] = [];
      vi.stubGlobal("Bun", {
        secrets: {
          get: async ({ name }: { name: string }) => {
            reads.push(name);
            return name === "sync-url" ? "https://worker.example" : "token";
          },
        },
      });
      return { reads, requested };
    };

    test("fleet show reads each one once", async () => {
      const { reads, requested } = store();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      try {
        const root = Command.make("outfitting-manager").pipe(
          Command.withSubcommands([fleetCommand]),
        );
        await Effect.runPromise(
          runCli(root, "1.0.0", ["fleet", "show", "--json"], { isTTY: false, write: () => {} }),
        );
        expect(String(log.mock.calls[0]?.[0])).toContain('"box"');
      } finally {
        log.mockRestore();
      }
      expect(requested).toHaveLength(4);
      expect(reads.toSorted()).toEqual(["sync-token", "sync-url"]);
    });

    test("the tui Fleet screen reads each one once per refresh", async () => {
      const { reads } = store();
      const { rows } = await Effect.runPromise(OVERVIEWS.Fleet);
      expect(rows.map(({ name }) => name)).toEqual(["box"]);
      expect(reads.toSorted()).toEqual(["sync-token", "sync-url"]);
      await Effect.runPromise(OVERVIEWS.Fleet);
      expect(reads).toHaveLength(4);
    });
  });
});

describe("config section", () => {
  let git: (cwd: string, ...args: string[]) => Promise<string>;

  beforeEach(async () => {
    const gitConfig = join(root, "gitconfig");
    await writeFile(gitConfig, "");
    for (const [name, value] of Object.entries({
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    })) {
      vi.stubEnv(name, value);
    }
    git = async (cwd, ...args) => {
      const result = await runCommand("git", ["-C", cwd, ...args], { inherit: false });
      expect(result.code, result.stderr).toBe(0);
      return result.stdout;
    };
  });

  test("counts upstream commits the last switch did not apply, after fetching", async () => {
    const upstream = join(root, "upstream.git");
    const checkout = join(root, "checkout");
    const other = join(root, "other");
    await git(root, "init", "--bare", "-b", "main", upstream);
    await git(root, "clone", upstream, checkout);
    await git(checkout, "commit", "--allow-empty", "-m", "applied");
    await git(checkout, "push", "origin", "main");
    vi.stubEnv("OUTFITTING_REPO", checkout);
    const config = await loadConfig({ stateRoot: join(root, "config") });
    const appliedPath = join(root, "applied.json");
    await recordAppliedConfig(config, { path: appliedPath, now: 1000 });

    await git(root, "clone", upstream, other);
    await git(other, "commit", "--allow-empty", "-m", "second");
    await git(other, "commit", "--allow-empty", "-m", "third");
    await git(other, "push", "origin", "main");

    const context = { platform: "linux", config, run: runCommand, which, publish: false } as const;
    const stale = await measureConfig({ ...context, refresh: false }, appliedPath);
    expect(stale).toMatchObject({ behind: 0, fetched: false, upstream: "origin/main" });

    const fresh = await measureConfig({ ...context, refresh: true }, appliedPath);
    expect(fresh).toMatchObject({
      behind: 2,
      fetched: true,
      applied_at: 1000,
      applied_dirty: false,
    });
    expect(fresh?.commits.map((commit) => commit.subject)).toEqual(["third", "second"]);
  });
});

describe("fleet refresh", () => {
  const entry = (machine: Record<string, unknown>) => ({
    machine: "jfa-mac-mini",
    sections: {
      machine: {
        measured_at: 1,
        received_at: 1,
        schema: 1,
        cli_version: "0.21.1",
        data: {
          platform: "macos",
          arch: "arm64",
          profile: "mac",
          machine_id_configured: true,
          source_mode: "remote",
          checkout: "clean",
          binary: "/Users/me/.local/bin/outfitting-manager",
          tailscale_name: "jfa-mac-mini",
          ...machine,
        },
      },
    },
    comparison_errors: {},
  });
  const remote = (args: ReadonlyArray<string>) => args.at(-1)!;

  test("targets --target, then [fleet.targets], then the reported Tailscale name", () => {
    const config = { fleet: { targets: { "jfa-mac-mini": "me@mac" } } };
    expect(planRefresh(entry({}), {}, { refresh: true }).target).toBe("jfa-mac-mini");
    expect(planRefresh(entry({}), config, { refresh: true }).target).toBe("me@mac");
    expect(planRefresh(entry({}), config, { target: "other", refresh: true }).target).toBe("other");
    expect(() => planRefresh(entry({ tailscale_name: undefined }), {}, { refresh: true })).toThrow(
      /--target/,
    );
  });

  test("refuses targets ssh would read as an option", () => {
    for (const target of ["-oProxyCommand=touch /tmp/x", "host -oX", "a@-b"]) {
      expect(() => planRefresh(entry({}), {}, { target, refresh: true })).toThrow(/Refusing/);
    }
  });

  test("runs the reported binary under /bin/sh, or outfitting-manager from PATH", () => {
    const plan = planRefresh(entry({}), {}, { refresh: false });
    expect(plan.args.slice(-3, -1)).toEqual(["--", "jfa-mac-mini"]);
    expect(plan.forwardCredentials).toBe(false);
    expect(remote(plan.args)).toMatch(
      /^\/bin\/sh -c 'PATH=".*\$HOME\/\.local\/bin.*:\$PATH"; export PATH; exec \/Users\/me\/\.local\/bin\/outfitting-manager report --push --no-refresh'$/,
    );
    // A report from a dev checkout names bun; a quote would break out of the shell string.
    for (const binary of ["/home/me/.bun/bin/bun", "/opt/it's/outfitting-manager"]) {
      const command = remote(planRefresh(entry({ binary }), {}, { refresh: true }).args);
      expect(command).toMatch(/exec outfitting-manager report --push'$/);
    }
  });

  test("runs a Windows machine's reported .exe by its absolute path, without a shell wrapper", () => {
    const binary = String.raw`C:\Users\me\AppData\Local\Programs\OutfittingManager\outfitting-manager.exe`;
    const windows = { platform: "windows", binary, tailscale_name: "jfa-windows" };
    const plan = planRefresh(entry(windows), {}, { refresh: false });
    // Its session cannot read Credential Manager, so it reads this machine's from stdin.
    expect(plan.args.slice(-3)).toEqual([
      "--",
      "jfa-windows",
      `${binary} report --push --credentials-stdin --no-refresh`,
    ]);
    expect(plan.forwardCredentials).toBe(true);
    // sshd starts sessions with only the machine PATH, which has no outfitting-manager, and cmd
    // splits a path at spaces and expands % and &, so there is no fallback.
    for (const bad of [
      String.raw`C:\Users\Jane Doe\AppData\Local\Programs\OutfittingManager\outfitting-manager.exe`,
      String.raw`C:\Users\me\.bun\bin\bun.exe`,
      String.raw`C:\Users\%USERNAME%\outfitting-manager.exe`,
      String.raw`C:\a&calc\outfitting-manager.exe`,
      String.raw`outfitting-manager.exe`,
      "/Users/me/.local/bin/outfitting-manager",
    ]) {
      expect(() => planRefresh(entry({ ...windows, binary: bad }), {}, { refresh: true })).toThrow(
        /Cannot refresh jfa-mac-mini over SSH/,
      );
    }
  });

  test("refuses the fleet pseudo-machine and machines that never reported", () => {
    expect(refuseRefresh("outfitting", [])).toMatch(/not a machine/);
    expect(refuseRefresh("nope", [entry({})])).toBe(
      "nope has never reported; known machines: jfa-mac-mini.",
    );
    expect(refuseRefresh("jfa-mac-mini", [entry({})])).toBeUndefined();
  });
});
