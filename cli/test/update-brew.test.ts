import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStatusSession, ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";

import type { RunCommandOptions, RunCommandResult } from "@/process";
import { pushLockfile } from "@/sync";
import { applyBrew, parseBrewfileManifest, updateBrew } from "@/update/brew";
import { captureHomebrewInventory, pushHomebrewInventory } from "@/update/snapshot";

const temps: string[] = [];
vi.mock("@/sync", () => ({ pushLockfile: vi.fn() }));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(pushLockfile).mockReset();
  await Promise.all(temps.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

test("Brewfile parsing reads single- and double-quoted taps and ignores unrelated records", () => {
  const brewfile = [
    'tap "hashicorp/tap", trusted: true',
    "tap 'cloudflare/cloudflare'",
    'brew "jq"',
    'brew "jq"',
    'cask "Firefox"',
    'package "not-homebrew"',
  ].join("\n");
  expect(parseBrewfileManifest(brewfile)).toEqual({
    taps: ["hashicorp/tap", "cloudflare/cloudflare"],
    formulae: ["jq"],
    casks: ["Firefox"],
  });
});

describe("captureHomebrewInventory", () => {
  test("formats taps formulae casks with stable header", async () => {
    const run = async (command: string, args: ReadonlyArray<string>): Promise<RunCommandResult> => {
      expect(command).toBe("brew");
      const key = args.join(" ");
      if (key === "tap") {
        return { code: 0, stdout: "z/tap\na/tap\n", stderr: "" };
      }
      if (key === "list --formula --versions") {
        return { code: 0, stdout: "zsh 5.9\nbun 1.0\n", stderr: "" };
      }
      if (key === "list --cask --versions") {
        return { code: 0, stdout: "firefox 120\n", stderr: "" };
      }
      throw new Error(`unexpected brew args: ${key}`);
    };

    const body = await Effect.runPromise(captureHomebrewInventory(run));
    expect(body.startsWith("outfitting-homebrew-inventory-v1\n")).toBe(true);
    expect(body).toContain("[taps]\na/tap\nz/tap\n");
    expect(body).toContain("[formulae]\nbun 1.0\nzsh 5.9\n");
    expect(body).toContain("[casks]\nfirefox 120\n");
  });
});

test("apply reconciles the local Brewfile without upgrading or cleaning extras", async () => {
  const root = await mkdtemp(join(tmpdir(), "outfitting-brew-apply-"));
  temps.push(root);
  const brewfile = join(root, "Brewfile");
  await writeFile(brewfile, 'brew "jq"\n', "utf8");
  const recorded: Array<ReadonlyArray<string>> = [];

  const applyEffect = applyBrew({
    config: {
      configPath: join(root, "config.toml"),
      stateRoot: root,
      machineId: "test:aarch64-darwin",
      machineIdOverridden: true,
    },
    brewfilePath: brewfile,
    which: async () => "/opt/homebrew/bin/brew",
    run: async (command, args) => {
      recorded.push([command, ...args]);
      return { code: 0, stdout: "", stderr: "" } satisfies RunCommandResult;
    },
  }) as unknown as Effect.Effect<void, unknown, never>;
  await Effect.runPromise(applyEffect);

  expect(recorded).toEqual([["brew", "bundle", "--no-upgrade", `--file=${brewfile}`]]);
});

test("apply --prune removes only the confirmed dry-run plan and never forces when declined", async () => {
  const root = await mkdtemp(join(tmpdir(), "outfitting-brew-prune-"));
  temps.push(root);
  const brewfile = join(root, "Brewfile");
  await writeFile(brewfile, 'brew "jq"\n', "utf8");
  // Captured from Homebrew 7.0.17 with stdout piped; the cache section must not count as removals.
  const dryRun = [
    "Would uninstall casks:",
    "cmux",
    "t3-code@nightly",
    "Would uninstall formulae:",
    "sqlcipher",
    "Would untap:",
    "0xerwin1/dbflux",
    "Would `brew cleanup`:",
    "Would remove: /Users/me/Library/Caches/Homebrew/ripgrep--15.2.0 (2.1MB)",
    "Run `brew bundle cleanup --force` to make these changes.",
    "",
  ].join("\n");
  const prune = async (confirmed: boolean) => {
    const recorded: string[] = [];
    const output: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => output.push(String(line)));
    await Effect.runPromise(
      applyBrew({
        config: {
          configPath: join(root, "config.toml"),
          stateRoot: root,
          machineId: "test:aarch64-darwin",
          machineIdOverridden: true,
        },
        brewfilePath: brewfile,
        prune: true,
        confirm: Effect.succeed(confirmed),
        which: async () => "/opt/homebrew/bin/brew",
        run: async (_command, args) => {
          recorded.push(args.join(" "));
          return args.join(" ") === `bundle cleanup --file=${brewfile}`
            ? { code: 1, stdout: dryRun, stderr: "" }
            : { code: 0, stdout: "", stderr: "" };
        },
      }),
    );
    vi.restoreAllMocks();
    return { recorded, output: output.join("\n") };
  };

  const accepted = await prune(true);
  expect(accepted.recorded).toEqual([
    `bundle --no-upgrade --file=${brewfile}`,
    `bundle cleanup --file=${brewfile}`,
    `bundle cleanup --force --file=${brewfile}`,
  ]);
  expect(accepted.output).toContain("uninstall casks: t3-code@nightly");
  expect(accepted.output).toContain("uninstall formulae: sqlcipher");
  expect(accepted.output).toContain("untap: 0xerwin1/dbflux");
  expect(accepted.output).not.toContain("ripgrep");

  const declined = await prune(false);
  expect(declined.recorded).not.toContain(`bundle cleanup --force --file=${brewfile}`);
});

test("Homebrew apply warns and returns normally for a failed bundle unless strict", async () => {
  const root = await mkdtemp(join(tmpdir(), "outfitting-brew-partial-"));
  temps.push(root);
  const brewfile = join(root, "Brewfile");
  await writeFile(brewfile, 'brew "jq"\n', "utf8");
  const options = {
    config: {
      configPath: join(root, "config.toml"),
      stateRoot: root,
      machineId: "test:aarch64-darwin",
      machineIdOverridden: true,
    },
    brewfilePath: brewfile,
    which: async () => "/opt/homebrew/bin/brew",
    run: async (
      _command: string,
      _args: ReadonlyArray<string>,
      options?: RunCommandOptions,
    ): Promise<RunCommandResult> => {
      expect(options?.inherit).toBe(false);
      return { code: 1, stdout: "", stderr: "bundle failed" };
    },
  };
  const terminal = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

  const reports: string[] = [];
  const session = createStatusSession({
    app: "outfitting-manager",
    titlePrefix: "Outfitting Manager",
    output: { isTTY: true, write: (chunk) => void reports.push(chunk) },
  });
  session.begin("apply");
  await Effect.runPromise(applyBrew(options).pipe(Effect.provideService(ProgramStatus, session)));
  session.close();
  expect(reports.at(-1)).toContain("state=error");
  expect(reports.join("")).not.toContain("state=done");
  await expect(Effect.runPromise(applyBrew({ ...options, strict: true }))).rejects.toThrow(
    /brew bundle failed/,
  );
  expect(
    terminal.mock.calls
      .map(([chunk]) => String(chunk))
      .join("")
      .match(/bundle failed/g),
  ).toHaveLength(2);
});

test("update --no-push upgrades installed packages and still writes observed inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "outfitting-brew-update-"));
  temps.push(root);
  const calls: string[] = [];
  await Effect.runPromise(
    updateBrew({
      config: {
        configPath: join(root, "config.toml"),
        stateRoot: root,
        machineId: "test:aarch64-darwin",
        machineIdOverridden: true,
      },
      noPush: true,
      which: async () => "brew",
      run: async (_command, args) => {
        calls.push(args.join(" "));
        return { code: 0, stderr: "", stdout: args[0] === "list" ? "manual-tool 2.0\n" : "" };
      },
    }),
  );
  expect(calls).toEqual([
    "update",
    "upgrade",
    "upgrade --cask",
    "tap",
    "list --formula --versions",
    "list --cask --versions",
  ]);
  expect(await readFile(join(root, "homebrew-inventory.txt"), "utf8")).toContain("manual-tool 2.0");
  expect(pushLockfile).not.toHaveBeenCalled();
});

test("inventory upload uses its captured bytes even if another invocation replaces the local snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "outfitting-brew-inventory-race-"));
  temps.push(root);
  const local = join(root, "homebrew-inventory.txt");
  const uploaded: string[] = [];
  vi.mocked(pushLockfile).mockImplementation(({ path }) =>
    Effect.promise(async () => {
      expect(path).not.toBe(local);
      uploaded.push(await readFile(path!, "utf8"));
      await writeFile(local, "another invocation");
      expect(await readFile(path!, "utf8")).toBe(uploaded[0]);
      return undefined;
    }),
  );
  await Effect.runPromise(
    pushHomebrewInventory({
      config: {
        configPath: join(root, "config.toml"),
        stateRoot: root,
        machineId: "test:aarch64-darwin",
        machineIdOverridden: true,
      },
      run: async (_command, args) => ({
        code: 0,
        stdout: args[0] === "tap" ? "example/tap\n" : "",
        stderr: "",
      }),
    }),
  );
  expect(uploaded).toHaveLength(1);
  expect(uploaded[0]).toContain("example/tap");
});
