import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import type { StatusOutput } from "@jfalava/ui-effect-cli/status";
import type { RestartsSection } from "@outfitting/contract";
import { ConfigProvider, Effect } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { runCli } from "@/cli/run";
import type { runCommand } from "@/process";
import { formatRestarts } from "@/report/display";
import { findRestarts, restartsAfterRun } from "@/report/restarts";
import type { WindowsSnapshot } from "@/report/restarts";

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

test("finds Windows programs moved aside or left on an old Scoop version, and pending replacements", async () => {
  const REX = String.raw`C:\Users\me\AppData\Local\Rex\rex.exe`;
  const SCOOP = String.raw`C:\Users\me\scoop\apps`;
  const VENDOR = String.raw`C:\Program Files\Vendor`;
  const snapshot: WindowsSnapshot = {
    processes: [
      // Windows lets a running program be renamed, not replaced: updaters move it aside.
      { pid: 10, launchPath: REX, path: `${REX}.old-123` },
      { pid: 11, launchPath: REX, path: `${REX}.old-123` },
      {
        pid: 12,
        launchPath: String.raw`C:\Tools\gone.exe`,
        path: String.raw`C:\Config.Msi\3f2a.rbf`,
      },
      // Paths differ only in case: the same file.
      {
        pid: 13,
        launchPath: String.raw`C:\PROGRAM FILES\App\app.exe`,
        path: String.raw`C:\Program Files\App\app.exe`,
      },
      { pid: 20, launchPath: `${SCOOP}\\jq\\1.7.1\\jq.exe`, path: `${SCOOP}\\jq\\1.7.1\\jq.exe` },
      {
        pid: 21,
        launchPath: `${SCOOP}\\fzf\\0.75.0\\fzf.exe`,
        path: `${SCOOP}\\fzf\\0.75.0\\fzf.exe`,
      },
      {
        pid: 22,
        launchPath: `${VENDOR}\\apps\\tool\\bin\\tool.exe`,
        path: `${VENDOR}\\apps\\tool\\bin\\tool.exe`,
      },
      // A volume without a drive letter, and this process, which `self-update` moves aside.
      { pid: 30, launchPath: undefined, path: String.raw`C:\mnt\data\tool.exe` },
      {
        pid: 99,
        launchPath: String.raw`C:\bin\outfitting-manager.exe`,
        path: String.raw`C:\bin\outfitting-manager.exe.old-99`,
      },
    ],
    allUsers: false,
    pendingRenames: [
      // Leftovers: the new file is gone, so nothing waits.
      String.raw`*1\??\C:\Windows\System32\spool\drivers\x64\3\New\UNIDRV.DLL`,
      String.raw`*1\??\C:\Windows\System32\spool\drivers\x64\3\UNIDRV.DLL`,
      `\\??\\${VENDOR}\\core.dll.new`,
      `!\\??\\${VENDOR}\\core.dll`,
      `*1\\??\\${VENDOR}\\ui.dll.new`,
      `!\\??\\${VENDOR}\\ui.dll`,
      // A delete only removes a leftover.
      String.raw`*2\??\C:\Program Files\OneDrive\Update\OneDriveSetup.exe`,
      "",
      "",
      "",
    ],
    rebootKeys: [
      String.raw`SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending`,
    ],
  };
  const onDisk = new Set([REX, `${VENDOR}\\core.dll.new`, `${VENDOR}\\ui.dll.new`]);
  const currents: Record<string, string> = {
    [`${SCOOP}\\jq\\current`]: `${SCOOP}\\jq\\1.8.2`,
    [`${SCOOP}\\fzf\\current`]: `${SCOOP}\\fzf\\0.75.0`,
  };
  const options = {
    platform: "windows" as const,
    pid: 99,
    changedAt: async (path: string) => (onDisk.has(path) ? 1 : undefined),
    realpath: async (path: string) => currents[path] ?? Promise.reject(new Error("ENOENT")),
  };
  await expect(
    findRestarts({ ...options, windowsSnapshot: async () => snapshot }),
  ).resolves.toEqual({
    reboot_required: true,
    all_users: false,
    programs: [
      { name: "Windows", reason: "component updates wait for a restart" },
      { name: VENDOR, reason: "2 files replaced at restart" },
      {
        name: "gone",
        pid: 12,
        path: String.raw`C:\Tools\gone.exe`,
        reason: "program file moved since start",
      },
      {
        name: "jq",
        pid: 20,
        path: `${SCOOP}\\jq\\1.7.1\\jq.exe`,
        running: "1.7.1",
        installed: "1.8.2",
        reason: "newer Scoop version installed",
      },
      { name: "rex", pid: 10, path: REX, reason: "program file replaced since start" },
    ],
  });
  const quiet = { processes: [], allUsers: true, pendingRenames: [], rebootKeys: [] };
  await expect(findRestarts({ ...options, windowsSnapshot: async () => quiet })).resolves.toEqual({
    reboot_required: false,
    all_users: true,
    programs: [],
  });
});

/** A directory standing in for `/`, holding the given files and directories. */
async function fixtureRoot(files: Record<string, string>, directories: ReadonlyArray<string>) {
  const root = await mkdtemp(join(tmpdir(), "restarts-"));
  for (const directory of directories) {
    await mkdir(join(root, directory), { recursive: true });
  }
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

test("reads every process through sudo on Linux and names system services by their unit", async () => {
  const dump = [
    // `find` prints `./<pid>`; kernel threads and unreadable processes have no target.
    "./2/exe:",
    "./410/exe:/usr/sbin/sshd (deleted)",
    "./411/exe:/usr/sbin/sshd (deleted)",
    "./500/exe:/usr/bin/python3.12",
    "./600/exe:/usr/lib/systemd/systemd-journald",
    "./700/exe:/memfd:runc (deleted)",
    "./800/exe:/opt/tool/bin/tool (deleted)",
    "./900/exe:/home/me/.local/bin/outfitting-manager (deleted)",
    "./950/exe:/usr/lib/systemd/systemd-executor (deleted)",
    "410/maps:/usr/lib/aarch64-linux-gnu/libssl.so.3 (deleted)",
    "500/maps:/usr/lib/aarch64-linux-gnu/libssl.so.3 (deleted)",
    // Deleted caches and shared memory are not code.
    "600/maps:/dev/shm/journal-cache (deleted)",
    "600/maps:/var/cache/thing.db (deleted)",
    "410/cgroup:0::/system.slice/ssh.service",
    "411/cgroup:0::/system.slice/ssh.service",
    "500/cgroup:0::/user.slice/user-1000.slice/session-3.scope",
    "600/cgroup:0::/system.slice/systemd-journald.service",
    "800/cgroup:0::/system.slice/system-tool.slice/tool@main.service/worker",
    // The user session's (sd-pam) helper runs systemd-executor.
    "950/cgroup:0::/user.slice/user-1000.slice/user@1000.service/init.scope",
  ].join("\n");
  const run = vi.fn<typeof runCommand>(async () => ({ code: 0, stdout: dump, stderr: "" }));
  const root = await fixtureRoot(
    {
      "run/reboot-required": "*** System restart required ***\n",
      "run/reboot-required.pkgs": "linux-image-6.8.0-51-generic\nlinux-base\nlinux-base\n",
    },
    ["lib/modules/6.8.0-50-generic", "lib/modules/6.8.0-51-generic"],
  );
  const present = new Set(["/usr/sbin/sshd", "/usr/lib/aarch64-linux-gnu/libssl.so.3"]);

  const section = await findRestarts({
    platform: "linux",
    run,
    uid: 1000,
    pid: 900,
    root,
    kernelRelease: "6.8.0-50-generic",
    changedAt: async (path) => (present.has(path) ? at(1, 0) : undefined),
  });

  expect(section).toEqual({
    reboot_required: true,
    all_users: true,
    programs: [
      { name: "linux-image-6.8.0-51-generic", reason: "package asks for a reboot" },
      { name: "linux-base", reason: "package asks for a reboot" },
      {
        name: "python3.12",
        pid: 500,
        path: "/usr/bin/python3.12",
        reason: "libssl.so.3 replaced since start",
      },
      {
        name: "ssh.service",
        pid: 410,
        path: "/usr/sbin/sshd",
        reason: "program file replaced since start",
      },
      {
        name: "tool@main.service",
        pid: 800,
        path: "/opt/tool/bin/tool",
        reason: "program file removed since start",
      },
      {
        name: "user@1000.service",
        pid: 950,
        path: "/usr/lib/systemd/systemd-executor",
        reason: "program file removed since start",
      },
    ],
  });
  expect(run.mock.calls.map(([command, args]) => [command, ...args.slice(0, 2)])).toEqual([
    ["sudo", "-n", "true"],
    ["sudo", "-n", "sh"],
  ]);
});

test("reads only this user's processes without sudo, and compares the booted NixOS system", async () => {
  const store = (letter: string, name: string) => `/nix/store/${letter.repeat(32)}-${name}`;
  const OLD_SSH = store("a", "openssh-10.0p1");
  const NEW_SSH = store("b", "openssh-10.0p2");
  const OLD_GLIBC = store("c", "glibc-2.40-36");
  const NEW_GLIBC = store("d", "glibc-2.40-66");
  // The booted kernel-modules link is an aggregate whose closure holds the modules udevd maps.
  const BOOTED_MODULES = store("m", "linux-6.18.60-modules");
  const MAPPED_MODULES = store("o", "linux-6.18.60-modules");
  const dump = [
    `./300/exe:${OLD_SSH}/bin/sshd`,
    "./301/exe:/home/me/.local/bin/amp",
    `./302/exe:${NEW_SSH}/bin/ssh`,
    `300/maps:${OLD_GLIBC}`,
    `300/maps:${OLD_SSH}`,
    `301/maps:${OLD_GLIBC}`,
    `302/maps:${NEW_GLIBC}`,
    `302/maps:${NEW_SSH}`,
    `./303/exe:${store("e", "systemd-262.2")}/lib/systemd/systemd-udevd`,
    `303/maps:${MAPPED_MODULES}`,
    "303/cgroup:0::/system.slice/systemd-udevd.service",
    "300/cgroup:0::/user.slice/user-1000.slice/user@1000.service/app.slice/ssh-agent.service",
  ].join("\n");
  const run = vi.fn<typeof runCommand>(async (command, args) => {
    if (command === "sudo") {
      throw Object.assign(new Error("spawn sudo ENOENT"), { code: "ENOENT" });
    }
    return {
      code: 0,
      stdout:
        command === "sh"
          ? dump
          : (args.includes("/nix/store/current-system")
              ? [NEW_SSH, NEW_GLIBC, ...(args.includes(BOOTED_MODULES) ? [MAPPED_MODULES] : [])]
              : [OLD_SSH, OLD_GLIBC, MAPPED_MODULES]
            ).join("\n"),
      stderr: "",
    };
  });
  const root = await fixtureRoot({}, []);
  const links: Record<string, string> = {
    [join(root, "run/booted-system/kernel")]: `${store("k", "linux-6.18.60")}/Image`,
    [join(root, "run/booted-system/initrd")]: `${store("i", "initrd-linux-6.18.60")}/initrd`,
    [join(root, "run/booted-system/kernel-modules")]: BOOTED_MODULES,
    [join(root, "run/current-system/kernel")]: `${store("l", "linux-6.18.66")}/Image`,
    [join(root, "run/current-system/initrd")]: `${store("j", "initrd-linux-6.18.66")}/initrd`,
    [join(root, "run/current-system/kernel-modules")]: store("n", "linux-6.18.66-modules"),
    "/profile/bin/sshd": `${NEW_SSH}/bin/sshd`,
  };

  const section = await findRestarts({
    platform: "nixos",
    run,
    uid: 1000,
    root,
    kernelRelease: "6.18.60",
    changedAt: async () => at(1, 0),
    realpath: async (path) => {
      const target = links[path];
      if (target === undefined) {
        throw new Error(`ENOENT: ${path}`);
      }
      return target;
    },
    nixGenerations: async () => ({
      current: ["/nix/store/current-system"],
      old: ["/nix/store/old-system"],
    }),
    nixProfileRoots: ["/profile"],
  });

  expect(section).toEqual({
    reboot_required: true,
    all_users: false,
    programs: [
      {
        name: "kernel",
        running: "6.18.60",
        installed: "6.18.66",
        reason: "kernel changed since boot",
      },
      {
        name: "amp",
        pid: 301,
        path: "/home/me/.local/bin/amp",
        reason: "uses glibc-2.40-36 from an older Nix generation",
      },
      // A user service is named by its program: its cgroup is not a system service's. udevd keeps
      // the running kernel's modules until the reboot the kernel row asks for, so it has no row.
      {
        name: "sshd",
        pid: 300,
        path: `${OLD_SSH}/bin/sshd`,
        running: "10.0p1",
        installed: "10.0p2",
        reason: "newer Nix build installed",
      },
    ],
  });
});

test("says when only this user's processes were checked", () => {
  const lines = (section: RestartsSection) =>
    stripVTControlCharacters(formatRestarts(section).join("\n"));
  expect(lines({ all_users: false, programs: [] })).toBe(
    "  Restarts: none needed (your processes only; system services need sudo or an elevated administrator)",
  );
  expect(lines({ all_users: true, programs: [] })).toBe("  Restarts: none needed");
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
