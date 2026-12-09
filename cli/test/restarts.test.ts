import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import type { StatusOutput } from "@jfalava/ui-effect-cli/status";
import type { RestartsSection } from "@outfitting/contract";
import { ConfigProvider, Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { runCli } from "@/cli/run";
import type { runCommand } from "@/process";
import { findRestarts, restartsAfterRun } from "@/report/restarts";

const originalExitCode = process.exitCode;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

/** `ps` reports local time to the second; these are the same instants as epoch milliseconds. */
const at = (minute: number, second: number) => new Date(2026, 11, 9, 10, minute, second).getTime();
const psLine = (pid: number, uid: number, minute: number, second: number, name: string) =>
  `${String(pid).padStart(5)} ${String(uid).padStart(5)} Wed Dec  9 10:${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")} 2026     ${name}`;

const REX = "/Applications/Rex.app";
const HELPER = `${REX}/Contents/Frameworks/Rex Helper.app`;

test("finds this user's stale programs on macOS and merges an app with its helpers", async () => {
  const ps = [
    psLine(100, 501, 30, 0, `${REX}/Contents/MacOS/Rex`),
    psLine(101, 501, 30, 1, `${HELPER}/Contents/MacOS/Rex Helper`),
    // `ps` names processes by argv[0]; the kernel's path is what counts.
    psLine(200, 501, 40, 0, "amp"),
    psLine(201, 501, 40, 0, "./edge-tool"),
    psLine(300, 0, 40, 0, "/Users/me/bin/root-tool"),
    psLine(400, 501, 40, 0, "/Users/me/bin/outfitting-manager"),
    psLine(500, 501, 40, 0, "/usr/libexec/os-agent"),
    // Deleted executables: the kernel has no path; only an absolute argv[0] is left.
    psLine(600, 501, 40, 0, "gone-tool"),
    psLine(601, 501, 40, 0, "/Users/me/bin/old tool"),
    psLine(700, 501, 40, 0, "rg"),
  ].join("\n");
  const lsappinfo = [
    ` 1) "Rex" ASN:0x0-0x1:`,
    `    bundle path="${REX}"`,
    `    pid = 100 token=[sess=1 pid=100 uid:501,501,501] type="Foreground" Version="2274" fileType="APPL"`,
    ` 2) "Rex Helper" ASN:0x0-0x2:`,
    `    bundle path="${HELPER}"`,
    `    pid = 101 token=[sess=1 pid=101 uid:501,501,501] type="BackgroundOnly" Version="2274"`,
    ` 3) "Root App" ASN:0x0-0x3:`,
    `    bundle path="/Applications/Root App.app"`,
    `    pid = 300 token=[sess=1 pid=300 uid:0,0,0] Version="1"`,
  ].join("\n");
  const run = vi.fn<typeof runCommand>(async (command, args) => ({
    code: 0,
    stdout: command === "ps" ? ps : command === "lsappinfo" ? lsappinfo : "2275\n",
    stderr: "",
  }));
  const kernelPaths: Record<number, string> = {
    100: `${REX}/Contents/MacOS/Rex`,
    101: `${HELPER}/Contents/MacOS/Rex Helper`,
    200: "/Users/me/.amp/bin/amp",
    201: "/Users/me/bin/edge-tool",
    300: "/Users/me/bin/root-tool",
    400: "/Users/me/bin/outfitting-manager",
    500: "/usr/libexec/os-agent",
    700: "/opt/homebrew/Cellar/ripgrep/14.1.0/bin/rg",
  };
  const changes: Record<string, number | undefined> = {
    // Replaced while running, but the app's version difference says more.
    [`${REX}/Contents/MacOS/Rex`]: at(50, 0),
    [`${HELPER}/Contents/MacOS/Rex Helper`]: at(50, 0),
    // ps rounds the start down, so only a change a full second later is after the start.
    "/Users/me/.amp/bin/amp": at(40, 1),
    "/Users/me/bin/edge-tool": at(40, 0) + 999,
    "/Users/me/bin/root-tool": undefined,
    "/Users/me/bin/outfitting-manager": at(50, 0),
    "/usr/libexec/os-agent": undefined,
    "/Users/me/bin/old tool": undefined,
    "/opt/homebrew/Cellar/ripgrep/14.1.0/bin/rg": at(1, 0),
  };

  const section = await findRestarts({
    platform: "macos",
    run,
    uid: 501,
    pid: 400,
    executablePath: (pid) => kernelPaths[pid],
    changedAt: async (path) => changes[path],
    realpath: async (path) =>
      path === "/opt/homebrew/opt/ripgrep" ? "/opt/homebrew/Cellar/ripgrep/14.1.1" : path,
  });

  expect(section).toEqual({
    programs: [
      {
        name: "amp",
        pid: 200,
        path: "/Users/me/.amp/bin/amp",
        reason: "program file replaced since start",
      },
      {
        name: "old tool",
        pid: 601,
        path: "/Users/me/bin/old tool",
        reason: "program file removed since start",
      },
      {
        name: "Rex",
        pid: 100,
        path: REX,
        running: "2274",
        installed: "2275",
        reason: "app version differs from Info.plist",
      },
      {
        name: "rg",
        pid: 700,
        path: "/opt/homebrew/Cellar/ripgrep/14.1.0/bin/rg",
        running: "14.1.0",
        installed: "14.1.1",
        reason: "newer Homebrew version linked",
      },
    ],
  });
  // Start times are parsed in one layout, whatever the user's locale.
  expect(run.mock.calls.find(([command]) => command === "ps")?.[2]?.env?.LC_ALL).toBe("C");
});

test("flags programs from a Nix generation a switch replaced, not dev shells or current builds", async () => {
  const store = (name: string) => `/nix/store/${name.slice(0, 1).repeat(32)}-${name}`;
  const OLD_BASH = store("bash-5.3p9");
  const NEW_BASH = store("bash-interactive-5.3p20");
  const OLD_LESS = store("less-692");
  const NEW_LESS = `/nix/store/${"m".repeat(32)}-less-692`;
  const OLD_GREP = store("gnugrep-3.12");
  const SHELL_SLEEP = store("coreutils-9.12");
  const kernelPaths: Record<number, string> = {
    1: `${OLD_BASH}/bin/bash`,
    2: `${OLD_LESS}/bin/less`,
    3: `${OLD_GREP}/bin/grep`,
    4: `${SHELL_SLEEP}/bin/sleep`,
    5: `${NEW_BASH}/bin/bash`,
  };
  const ps = Object.keys(kernelPaths)
    .map((pid) => psLine(Number(pid), 501, 40, 0, "argv0"))
    .join("\n");
  const run = vi.fn<typeof runCommand>(async (command, args) => ({
    code: 0,
    stdout:
      command === "ps"
        ? ps
        : command === "nix-store"
          ? // The current generation needs the new builds; the old one, the old builds.
            (args.includes("/nix/store/current-system")
              ? [NEW_BASH, NEW_LESS]
              : [OLD_BASH, OLD_LESS, OLD_GREP]
            ).join("\n")
          : "",
    stderr: "",
  }));
  const linked: Record<string, string> = {
    "/profile/bin/bash": `${NEW_BASH}/bin/bash`,
    "/profile/bin/less": `${NEW_LESS}/bin/less`,
  };

  const section = await findRestarts({
    platform: "macos",
    run,
    uid: 501,
    executablePath: (pid) => kernelPaths[pid],
    changedAt: async () => at(1, 0),
    realpath: async (path) => {
      const target = linked[path];
      if (target === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return target;
    },
    nixGenerations: async () => ({
      current: ["/nix/store/current-system"],
      old: ["/nix/store/old-system"],
    }),
    nixProfileRoots: ["/missing-profile", "/profile"],
  });

  expect(section?.programs).toEqual([
    {
      name: "bash",
      pid: 1,
      path: `${OLD_BASH}/bin/bash`,
      running: "5.3p9",
      installed: "5.3p20",
      reason: "newer Nix build installed",
    },
    { name: "grep", pid: 3, path: `${OLD_GREP}/bin/grep`, reason: "removed from the Nix profile" },
    // A rebuild of the same version has no version pair to show.
    { name: "less", pid: 2, path: `${OLD_LESS}/bin/less`, reason: "newer Nix build installed" },
  ]);
});

test("checks nothing outside macOS", async () => {
  const run = vi.fn<typeof runCommand>();
  await expect(findRestarts({ platform: "linux", run })).resolves.toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

const AMP: RestartsSection = {
  programs: [{ name: "amp", pid: 200, reason: "program file replaced since start" }],
};

/** One leaf command whose work is followed by the restart check, run like the real CLI. */
async function runUpdate(work: Effect.Effect<void>, find: () => Promise<RestartsSection>) {
  const chunks: string[] = [];
  const status: StatusOutput = { isTTY: true, write: (chunk) => void chunks.push(chunk) };
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([Command.make("update", {}, () => work.pipe(restartsAfterRun(find)))]),
  );
  await Effect.runPromise(
    runCli(root, "1.0.0", ["update"], status).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    ),
  );
  const last = [...chunks.join("").matchAll(/\u001b\]7501;([^\u001b]*)\u001b\\/g)].at(-1)?.[1];
  const pairs = new Map(last?.split(":").map((pair) => pair.split("=", 2) as [string, string]));
  return {
    state: pairs.get("state"),
    msg: Buffer.from(pairs.get("msg") ?? "", "base64").toString(),
    stdout: vi.mocked(console.log).mock.calls.flat().join("\n"),
    stderr: vi.mocked(console.error).mock.calls.flat().join("\n"),
  };
}

test("a successful run that leaves programs on old code ends done and names them", async () => {
  const result = await runUpdate(Effect.void, async () => AMP);
  expect(result).toMatchObject({ state: "done", msg: "Done · 1 needs a restart: amp" });
  expect(result.stdout).toContain("Restarts: 1 needs a restart: amp");
  expect(process.exitCode).toBeUndefined();
});

test("a partial run keeps its error outcome and message, and gains the restart list", async () => {
  const partial = Effect.flatMap(ProgramStatus, (session) =>
    Effect.sync(() => session.summary("Homebrew apply was partial.", true)),
  );
  await expect(runUpdate(partial, async () => AMP)).resolves.toMatchObject({
    state: "error",
    msg: "Homebrew apply was partial. · 1 needs a restart: amp",
  });
});

test("nothing to restart leaves the status alone, and a failed check only warns", async () => {
  const none = await runUpdate(Effect.void, async () => ({ programs: [] }));
  expect(none).toMatchObject({ state: "done", msg: "update: Done" });
  expect(none.stdout).not.toContain("Restarts");

  const failed = await runUpdate(Effect.void, async () => {
    throw new Error("ps exited 1");
  });
  expect(failed).toMatchObject({ state: "done", msg: "update: Done" });
  expect(failed.stderr).toContain("Could not check for programs to restart: ps exited 1");
});
