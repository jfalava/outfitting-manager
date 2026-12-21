import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, release, userInfo } from "node:os";
import { basename, join, win32 } from "node:path";

import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import type { StatusSession } from "@jfalava/ui-effect-cli/status";
import type { RestartProgram, RestartsSection } from "@outfitting/contract";
import { Cause, Console, Effect } from "effect";

import { tryPromise } from "@/effect";
import { errorMessage, isNotFound } from "@/errors";
import { hostPlatform } from "@/platform";
import type { HostPlatform } from "@/platform";
import { runCommand } from "@/process";
import { formatRestarts, restartsSummary } from "@/report/display";
import { ui } from "@/ui";

export interface FindRestartsOptions {
  readonly platform?: HostPlatform;
  readonly run?: typeof runCommand;
  /** When the file at `path` last changed, or `undefined` when it is gone. */
  readonly changedAt?: (path: string) => Promise<number | undefined>;
  readonly realpath?: (path: string) => Promise<string>;
  /** The file the kernel runs for `pid`, or `undefined` once it is deleted. */
  readonly executablePath?: (pid: number) => string | undefined;
  /** This process, which `upgrade` replaces while it runs. */
  readonly pid?: number;
  readonly uid?: number;
  /** Nix profile generations; see `NixGenerations`. */
  readonly nixGenerations?: () => Promise<NixGenerations>;
  /** Where the current Nix profiles keep their `bin` and other directories. */
  readonly nixProfileRoots?: ReadonlyArray<string>;
  /** Linux: the directory holding `run` and `usr/lib/modules`; tests point it at a fixture. */
  readonly root?: string;
  /** Linux: the running kernel's release, as `uname -r` prints it. */
  readonly kernelRelease?: string;
  /** Windows: the processes and reboot signals to check; see `WindowsSnapshot`. */
  readonly windowsSnapshot?: () => Promise<WindowsSnapshot>;
}

/** What the Windows check reads from the system. */
export interface WindowsSnapshot {
  readonly processes: ReadonlyArray<WindowsProcess>;
  /** Whether every process could be opened, which takes an elevated administrator. */
  readonly allUsers: boolean;
  /** `PendingFileRenameOperations`: source and destination pairs; an empty destination deletes. */
  readonly pendingRenames: ReadonlyArray<string>;
  /** The keys of `WINDOWS_REBOOT_KEYS` that exist. */
  readonly rebootKeys: ReadonlyArray<string>;
}

/** A Windows process: the path it started from and the path its program file has now. */
export interface WindowsProcess {
  readonly pid: number;
  /** `undefined` when the volume has no drive letter, such as one mounted in a folder. */
  readonly launchPath: string | undefined;
  readonly path: string;
}

/** Store paths the Nix profiles point at now, and those of every older generation. */
export interface NixGenerations {
  readonly current: ReadonlyArray<string>;
  readonly old: ReadonlyArray<string>;
}

/** One of the user's processes: when it started and the executable it runs. */
interface RunningProcess {
  readonly pid: number;
  readonly startedAt: number;
  readonly path: string;
}

/** Programs macOS updates replace; restarting them is the OS update's job. */
const OS_PATH = /^\/(?:System|bin|sbin|usr(?!\/local\/)|Library\/Apple)\//;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** `  854   501 Wed Dec  9 10:39:23 2026     /Users/me/.local/bin/tool`; the name is `argv[0]`. */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+\w{3} (\w{3})\s+(\d+) (\d+):(\d+):(\d+) (\d{4})\s+(.*)$/;
/** libproc's PROC_PIDPATHINFO_MAXSIZE. */
const PID_PATH_MAX = 4096;
/** `ps` gives start times to the second, rounded down: a later change is at least this much later. */
const START_RESOLUTION_MS = 1000;

const changedAtOnDisk = async (path: string) => {
  try {
    const file = await stat(path);
    return Math.max(file.mtimeMs, file.birthtimeMs);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
};

/** libproc's `proc_pidpath`. Loaded on first use, so other platforms and Node tests never see it. */
async function kernelExecutablePath() {
  const { dlopen, FFIType } = await import("bun:ffi");
  const { symbols } = dlopen("/usr/lib/libproc.dylib", {
    proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  });
  const buffer = new Uint8Array(PID_PATH_MAX);
  return (pid: number) => {
    const length = symbols.proc_pidpath(pid, buffer, PID_PATH_MAX);
    return length > 0 ? new TextDecoder().decode(buffer.subarray(0, length)) : undefined;
  };
}

/**
 * The user's processes outside the OS. The path is the kernel's, since `ps` names a process by its
 * `argv[0]`, which is often relative or bare; once the file is deleted the kernel has no path, and
 * an absolute `argv[0]` is the best left.
 */
async function userProcesses(
  run: typeof runCommand,
  executablePath: (pid: number) => string | undefined,
  uid: number,
  ownPid: number,
) {
  // The C locale keeps `lstart` in the English layout PS_LINE reads.
  const ps = await run("ps", ["-axww", "-o", "pid=,uid=,lstart=,comm="], {
    inherit: false,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (ps.code !== 0) {
    throw new Error(`ps exited ${ps.code}: ${ps.stderr.trim()}`);
  }
  return ps.stdout.split("\n").flatMap((line): RunningProcess[] => {
    const match = PS_LINE.exec(line);
    if (match === null) {
      return [];
    }
    const [, pid, owner, month, day, hours, minutes, seconds, year, name = ""] = match;
    if (Number(owner) !== uid || Number(pid) === ownPid) {
      return [];
    }
    const path = executablePath(Number(pid)) ?? (name.startsWith("/") ? name : undefined);
    const startedAt = new Date(
      Number(year),
      MONTHS.indexOf(month ?? ""),
      Number(day),
      Number(hours),
      Number(minutes),
      Number(seconds),
    ).getTime();
    return path === undefined || OS_PATH.test(path) ? [] : [{ pid: Number(pid), startedAt, path }];
  });
}

/** Running apps and the `CFBundleVersion` LaunchServices recorded when each one launched. */
async function launchedApps(run: typeof runCommand) {
  const list = await run("lsappinfo", ["list"], { inherit: false });
  return list.stdout.split(/\n\s*\d+\) "/).flatMap((entry) => {
    const bundle = /bundle path="([^"]+\.app)"/.exec(entry)?.[1];
    const pid = /\bpid = (\d+)/.exec(entry)?.[1];
    const version = /Version="([^"]+)"/.exec(entry)?.[1];
    return bundle === undefined || pid === undefined || version === undefined
      ? []
      : [{ bundle, pid: Number(pid), version }];
  });
}

/** What made one process stale, before its app and its helpers are merged into one program. */
interface Finding extends Omit<RestartProgram, "name" | "pid" | "path"> {
  readonly pid: number;
  readonly path: string;
  /** Linux: the systemd service the process belongs to, which names its row. */
  readonly unit?: string | undefined;
}

/** Apps whose `Info.plist` now names another build than the one that launched. */
async function appVersionFindings(
  apps: ReadonlyArray<{ bundle: string; pid: number; version: string }>,
  run: typeof runCommand,
) {
  const findings = await Promise.all(
    apps.map(async (app): Promise<Finding[]> => {
      const plist = await run(
        "plutil",
        ["-extract", "CFBundleVersion", "raw", `${app.bundle}/Contents/Info.plist`],
        { inherit: false },
      );
      const installed = plist.stdout.trim();
      return plist.code === 0 && installed !== "" && installed !== app.version
        ? [
            {
              pid: app.pid,
              path: app.bundle,
              running: app.version,
              installed,
              reason: "app version differs from Info.plist",
            },
          ]
        : [];
    }),
  );
  return findings.flat();
}

/** A Homebrew formula's running and linked versions, when the formula has moved on. */
async function homebrewVersions(path: string, resolve: (path: string) => Promise<string>) {
  const [, prefix, name, running] = /^(.+)\/Cellar\/([^/]+)\/([^/]+)\//.exec(path) ?? [];
  if (prefix === undefined || running === undefined) {
    return undefined;
  }
  const installed = await resolve(`${prefix}/opt/${name}`).then(basename, () => undefined);
  return installed === undefined || installed === running ? undefined : { running, installed };
}

/** Whether the process's executable is gone, rewritten after it started, or superseded. */
function fileFinding(
  entry: RunningProcess,
  changedAt: number | undefined,
  versions: { running: string; installed: string } | undefined,
): Finding | undefined {
  const reason =
    changedAt === undefined
      ? "program file removed since start"
      : changedAt >= entry.startedAt + START_RESOLUTION_MS
        ? "program file replaced since start"
        : versions === undefined
          ? undefined
          : "newer Homebrew version linked";
  return reason === undefined
    ? undefined
    : { pid: entry.pid, path: entry.path, ...versions, reason };
}

/** A program's name: its app bundle's, or its executable's, without `.app` or `.exe`. */
const unixName = (path: string) => basename(path).replace(/\.app$/, "");
const windowsName = (path: string) => win32.basename(path).replace(/\.exe$/i, "");

/** The outermost app bundle the executable is in, so an app and its helpers are one program. */
const programPath = (path: string) => {
  const end = path.indexOf(".app/");
  return end === -1 ? path : path.slice(0, end + ".app".length);
};

/**
 * One program per systemd service, app bundle or executable: an app and its helpers are one row,
 * named after the outermost bundle, with the app's own pid; a service's processes are one row,
 * named after the service. A finding with versions says more than one without.
 */
function programs(
  findings: ReadonlyArray<Finding>,
  apps: ReadonlyArray<{ bundle: string; pid: number }>,
  nameOf: (path: string) => string,
) {
  const byKey = new Map<string, RestartProgram>();
  for (const { path, pid, unit, ...finding } of findings) {
    const key = unit ?? programPath(path);
    const known = byKey.get(key);
    if (known === undefined || (known.running === undefined && finding.running !== undefined)) {
      byKey.set(key, {
        name: unit ?? nameOf(key),
        pid: apps.find((app) => app.bundle === key)?.pid ?? known?.pid ?? pid,
        path: unit === undefined ? key : path,
        ...finding,
      });
    }
  }
  return [...byKey.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

/** The store path a file belongs to: `/nix/store/<hash>-<name>`. */
const STORE_PATH = /^\/nix\/store\/[0-9a-z]{32}-[^/]+/;

/** `/nix/store/<hash>-openssh-10.6p2` → `10.6p2`: the name's first part that starts with a digit. */
const storeVersion = (storePath: string) => /-(\d[^-]*)/.exec(basename(storePath).slice(32))?.[1];

/** Nix's profile directories, where each profile is a link to its current `<name>-<N>-link`. */
async function nixGenerationsOnDisk(): Promise<NixGenerations> {
  const directories = [
    "/nix/var/nix/profiles",
    `/nix/var/nix/profiles/per-user/${userInfo().username}`,
    join(homedir(), ".local/state/nix/profiles"),
  ];
  const target = (path: string) => realpath(path).catch(() => undefined);
  const found = await Promise.all(
    directories.map(async (directory) => {
      const entries = await readdir(directory).catch(() => []);
      const generations = entries.filter((entry) => /-\d+-link$/.test(entry));
      const profiles = [...new Set(generations.map((entry) => entry.replace(/-\d+-link$/, "")))];
      return {
        all: await Promise.all(generations.map((entry) => target(join(directory, entry)))),
        current: await Promise.all(profiles.map((profile) => target(join(directory, profile)))),
      };
    }),
  );
  // The running nix-darwin system counts as current even before the profile points at it.
  const current = new Set([
    ...found.flatMap((directory) => directory.current),
    await target("/run/current-system"),
  ]);
  current.delete(undefined);
  return {
    current: [...current].filter((path) => path !== undefined),
    old: [
      ...new Set(found.flatMap((directory) => directory.all).filter((path) => path !== undefined)),
    ].filter((path) => !current.has(path)),
  };
}

/** Every store path `roots` need at run time. */
async function closure(run: typeof runCommand, roots: ReadonlyArray<string>) {
  if (roots.length === 0) {
    return new Set<string>();
  }
  const result = await run("nix-store", ["--query", "--requisites", ...roots], { inherit: false });
  if (result.code !== 0) {
    throw new Error(`nix-store exited ${result.code}: ${result.stderr.trim()}`);
  }
  return new Set(result.stdout.split("\n").filter(Boolean));
}

/** The store paths the current Nix profiles need, and those the older generations do. */
interface NixClosures {
  readonly now: ReadonlySet<string>;
  readonly before: ReadonlySet<string>;
}

/**
 * Start reading the closures of `generations`, which takes longer than listing the processes to
 * check against them. A failure surfaces only where they are awaited: a machine that runs nothing
 * from the store does not need them.
 */
function startNixClosures(
  run: typeof runCommand,
  generations: () => Promise<NixGenerations>,
): Promise<NixClosures> {
  const closures = generations().then(async ({ current, old }) => {
    const [now, before] = await Promise.all([closure(run, current), closure(run, old)]);
    return { now, before };
  });
  closures.catch(() => undefined);
  return closures;
}

const NIX_PROFILE_ROOTS = [
  "/run/current-system/sw",
  `/etc/profiles/per-user/${userInfo().username}`,
  join(homedir(), ".nix-profile"),
  join(homedir(), ".local/state/nix/profiles/home-manager/home-path"),
];

/** A process to check against the Nix generations; Linux also lists the store paths it maps. */
interface StoreProcess {
  readonly pid: number;
  readonly path: string;
  readonly unit?: string | undefined;
  readonly libraries?: ReadonlyArray<string>;
}

/**
 * Programs running from, or on Linux mapping a library from, a store path an older profile
 * generation installed and the current ones no longer do: a switch replaced or removed them. A
 * store path no generation installed, such as a dev shell's, is left alone. The installed build is
 * the same file in a current profile.
 */
async function staleNixFindings(
  processes: ReadonlyArray<StoreProcess>,
  closures: Promise<NixClosures>,
  resolve: (path: string) => Promise<string>,
  profileRoots: ReadonlyArray<string> = NIX_PROFILE_ROOTS,
): Promise<Finding[]> {
  const fromStore = processes.flatMap((entry) => {
    const store = STORE_PATH.exec(entry.path)?.[0];
    const libraries = (entry.libraries ?? []).filter((library) => library !== store);
    return store === undefined && libraries.length === 0 ? [] : [{ entry, store, libraries }];
  });
  if (fromStore.length === 0) {
    return [];
  }
  const { now, before } = await closures;
  const isStale = (store: string | undefined) =>
    store !== undefined && before.has(store) && !now.has(store);
  const staleLibraries = fromStore.flatMap(({ entry, store, libraries }): Finding[] => {
    const library = isStale(store) ? undefined : libraries.find(isStale);
    return library === undefined
      ? []
      : [
          {
            pid: entry.pid,
            path: entry.path,
            unit: entry.unit,
            reason: `uses ${basename(library).slice(33)} from an older Nix generation`,
          },
        ];
  });
  const stale = fromStore.flatMap(({ entry, store }) =>
    store !== undefined && isStale(store) ? [{ entry, store }] : [],
  );
  const programFindings = await Promise.all(
    stale.map(async ({ entry, store }) => {
      const file = entry.path.slice(store.length);
      const builds = await Promise.all(
        profileRoots.map((root) => resolve(`${root}${file}`).catch(() => undefined)),
      );
      const installed = STORE_PATH.exec(builds.find((build) => build !== undefined) ?? "")?.[0];
      const finding: Finding = {
        pid: entry.pid,
        path: entry.path,
        unit: entry.unit,
        reason:
          installed === undefined ? "removed from the Nix profile" : "newer Nix build installed",
      };
      const running = storeVersion(store);
      const linked = installed === undefined ? undefined : storeVersion(installed);
      // A rebuild of the same version says nothing a version pair would add.
      return running === undefined || linked === undefined || running === linked
        ? finding
        : { ...finding, running, installed: linked };
    }),
  );
  return [...programFindings, ...staleLibraries];
}

/**
 * Prints, for every process `/proc` lets the caller read, `<pid>/exe:<target>`, the deleted files
 * and store paths it maps as `<pid>/maps:<path>`, and its cgroup as `<pid>/cgroup:<line>`. One
 * command, so `sudo` runs once; unreadable processes and kernel threads print an empty target.
 */
const PROC_SCRIPT = [
  "cd /proc || exit 1",
  String.raw`find . -mindepth 2 -maxdepth 2 -path './[0-9]*/exe' -printf '%h/exe:%l\n' 2>/dev/null`,
  String.raw`grep -sHoE ' /.* \(deleted\)$|/nix/store/[0-9a-z]{32}-[^/ ]+' [0-9]*/maps | sort -u`,
  String.raw`grep -sHE '^(0::|[0-9]+:name=systemd:)' [0-9]*/cgroup`,
  "exit 0",
].join("\n");
const PROC_LINE = /^(?:\.\/)?(\d+)\/(exe|maps|cgroup):(.*)$/;
const DELETED = " (deleted)";
/** Deleted entries that were never files on disk: memfd, shared memory, devices. */
const NOT_A_FILE = /^\/(?:memfd:|SYSV|dev\/|dev$|\[)/;
/** `cgroup` of a system service, possibly in a sub-slice such as `system-getty.slice`. */
const SYSTEM_UNIT = /:\/system\.slice\/(?:[^/]+\.slice\/)*([^/]+\.service)(?:\/|$)/;
/**
 * `cgroup` of a user's service manager and its `(sd-pam)` helper, whose executable is
 * `systemd-executor`: the user session, which only logging out and back in restarts.
 */
const USER_MANAGER = /:\/user\.slice\/user-\d+\.slice\/(user@\d+\.service)\/init\.scope$/;

interface LinuxProcess extends StoreProcess {
  /** The executable's inode is gone: deleted, or replaced by a new file at the same path. */
  readonly deleted: boolean;
  /** Deleted shared libraries it still maps. */
  readonly deletedLibraries: ReadonlyArray<string>;
}

/** Reads `/proc` as this user, or as root through `sudo -n` when that needs no password. */
async function linuxProcesses(run: typeof runCommand, uid: number, ownPid: number) {
  // A machine without sudo reads only this user's processes.
  const allUsers =
    uid === 0 ||
    (await run("sudo", ["-n", "true"], { inherit: false }).then(
      (check) => check.code === 0,
      () => false,
    ));
  const dump =
    allUsers && uid !== 0
      ? await run("sudo", ["-n", "sh", "-c", PROC_SCRIPT], { inherit: false })
      : await run("sh", ["-c", PROC_SCRIPT], { inherit: false });
  if (dump.code !== 0) {
    throw new Error(`reading /proc exited ${dump.code}: ${dump.stderr.trim()}`);
  }
  return { allUsers, processes: parseProcDump(dump.stdout, ownPid) };
}

/** The processes `PROC_SCRIPT` printed, by pid, without kernel threads and this one. */
function parseProcDump(stdout: string, ownPid: number): LinuxProcess[] {
  const byPid = new Map<number, { exe?: string; maps: string[]; unit?: string }>();
  for (const line of stdout.split("\n")) {
    const [, pid, kind, value = ""] = PROC_LINE.exec(line) ?? [];
    if (pid === undefined || Number(pid) === ownPid) {
      continue;
    }
    const entry = byPid.get(Number(pid)) ?? { maps: [] };
    byPid.set(Number(pid), entry);
    if (kind === "exe") {
      entry.exe = value;
    } else if (kind === "maps") {
      entry.maps.push(value.trim());
    } else {
      entry.unit ??= (SYSTEM_UNIT.exec(value) ?? USER_MANAGER.exec(value))?.[1];
    }
  }
  const processes = [...byPid].flatMap(([pid, { exe, maps, unit }]): LinuxProcess[] => {
    const deleted = exe?.endsWith(DELETED) ?? false;
    const path = deleted ? exe?.slice(0, -DELETED.length) : exe;
    if (path === undefined || !path.startsWith("/") || NOT_A_FILE.test(path)) {
      return [];
    }
    const deletedLibraries = maps.flatMap((mapped) => {
      const file = mapped.endsWith(DELETED) ? mapped.slice(0, -DELETED.length) : undefined;
      // Only shared objects; programs also map deleted caches and temporary files.
      return file !== undefined && /\.so(?:\.|$)/.test(basename(file)) ? [file] : [];
    });
    const libraries = maps.filter((mapped) => STORE_PATH.test(mapped));
    return [{ pid, path, unit, deleted, deletedLibraries, libraries }];
  });
  return processes.toSorted((a, b) => a.pid - b.pid);
}

/** Processes whose executable or a shared library it maps was deleted after it started. */
async function deletedFileFindings(
  processes: ReadonlyArray<LinuxProcess>,
  changedAt: (path: string) => Promise<number | undefined>,
) {
  const exists = async (path: string) =>
    (await changedAt(path).catch(() => Number.NEGATIVE_INFINITY)) !== undefined;
  const findings = await Promise.all(
    processes.map(async (entry): Promise<Finding[]> => {
      const { pid, path, unit } = entry;
      if (entry.deleted) {
        const replaced = await exists(path);
        return [
          {
            pid,
            path,
            unit,
            reason: replaced
              ? "program file replaced since start"
              : "program file removed since start",
          },
        ];
      }
      const library = entry.deletedLibraries[0];
      if (library === undefined) {
        return [];
      }
      const replaced = await exists(library);
      return [
        {
          pid,
          path,
          unit,
          reason: `${basename(library)} ${replaced ? "replaced" : "removed"} since start`,
        },
      ];
    }),
  );
  return findings.flat();
}

interface RebootState {
  /** `undefined` when no signal applies here, such as in a container. */
  readonly required: boolean | undefined;
  readonly rows: ReadonlyArray<RestartProgram>;
}

/** NixOS: the system that booted against the one switched to, for what only a reboot loads. */
async function nixosReboot(root: string, resolve: (path: string) => Promise<string>) {
  const parts = ["kernel", "initrd", "kernel-modules"];
  const target = (system: string, part: string) =>
    resolve(join(root, "run", system, part)).catch(() => undefined);
  const [booted, current] = await Promise.all(
    ["booted-system", "current-system"].map((system) =>
      Promise.all(parts.map((part) => target(system, part))),
    ),
  );
  if (booted?.[0] === undefined || current?.[0] === undefined) {
    return undefined;
  }
  if (booted.every((path, index) => path === current[index])) {
    return { required: false, rows: [] };
  }
  const [bootedKernel = "", currentKernel = ""] = [booted[0], current[0]].map(
    (path) => STORE_PATH.exec(path)?.[0] ?? "",
  );
  const [running, installed] = [storeVersion(bootedKernel), storeVersion(currentKernel)];
  const row: RestartProgram =
    bootedKernel === currentKernel
      ? { name: "kernel", reason: "initrd or kernel modules changed since boot" }
      : running === undefined || installed === undefined || running === installed
        ? { name: "kernel", reason: "kernel changed since boot" }
        : { name: "kernel", running, installed, reason: "kernel changed since boot" };
  return { required: true, rows: [row] };
}

/** Debian and Ubuntu: the packages that asked for a reboot when they were installed. */
async function debianReboot(root: string) {
  const read = (path: string) => readFile(join(root, path), "utf8").catch(() => undefined);
  const [flag, packages] = await Promise.all([
    read("run/reboot-required"),
    read("run/reboot-required.pkgs"),
  ]);
  if (flag === undefined) {
    return undefined;
  }
  const names = new Set((packages ?? "").split("\n").map((line) => line.trim()));
  return {
    required: true,
    rows: [...names].flatMap((name) =>
      name === "" ? [] : [{ name, reason: "package asks for a reboot" }],
    ),
  };
}

/** Arch and others that delete an old kernel's modules on upgrade: the running one's are gone. */
async function modulesReboot(root: string, kernelRelease: string) {
  const releases = await readdir(join(root, "lib/modules")).catch(() => undefined);
  if (releases === undefined) {
    return undefined;
  }
  return releases.includes(kernelRelease)
    ? { required: false, rows: [] }
    : {
        required: true,
        rows: [{ name: "kernel", reason: `modules for running kernel ${kernelRelease} are gone` }],
      };
}

async function linuxReboot(
  root: string,
  kernelRelease: string,
  resolve: (path: string) => Promise<string>,
): Promise<RebootState> {
  const signals = (
    await Promise.all([
      nixosReboot(root, resolve),
      debianReboot(root),
      modulesReboot(root, kernelRelease),
    ])
  ).filter((signal) => signal !== undefined);
  const required = signals.find((signal) => signal.required);
  return {
    required: signals.length === 0 ? undefined : required !== undefined,
    rows: required?.rows ?? [],
  };
}

/**
 * `generations` with NixOS's booted kernel modules counted as current. udevd and modprobe read the
 * running kernel's modules until a reboot, which the kernel row already asks for, so restarting
 * them changes nothing.
 */
const withBootedModules =
  (
    generations: () => Promise<NixGenerations>,
    root: string,
    resolve: (path: string) => Promise<string>,
  ) =>
  async (): Promise<NixGenerations> => {
    const [found, modules] = await Promise.all([
      generations(),
      resolve(join(root, "run/booted-system/kernel-modules")).catch(() => undefined),
    ]);
    return modules === undefined ? found : { current: [...found.current, modules], old: found.old };
  };

/**
 * Linux programs still running code an update replaced, system services included when `/proc` is
 * readable as root: executables and shared libraries deleted since start, which is how package
 * managers replace them, and programs or libraries from a Nix generation a switch replaced. Also
 * whether the kernel or boot files changed since boot.
 */
async function findLinuxRestarts(options: FindRestartsOptions): Promise<RestartsSection> {
  const run = options.run ?? runCommand;
  const resolve = options.realpath ?? realpath;
  const root = options.root ?? "/";
  const closures = startNixClosures(
    run,
    withBootedModules(options.nixGenerations ?? nixGenerationsOnDisk, root, resolve),
  );
  const [{ allUsers, processes }, reboot] = await Promise.all([
    linuxProcesses(run, options.uid ?? process.getuid?.() ?? -1, options.pid ?? process.pid),
    linuxReboot(root, options.kernelRelease ?? release(), resolve),
  ]);
  const findings = [
    ...(await deletedFileFindings(processes, options.changedAt ?? changedAtOnDisk)),
    ...(await staleNixFindings(processes, closures, resolve, options.nixProfileRoots)),
  ];
  const section = {
    all_users: allUsers,
    programs: [...reboot.rows, ...programs(findings, [], unixName)],
  };
  return reboot.required === undefined ? section : { reboot_required: reboot.required, ...section };
}

/** Keys under `HKEY_LOCAL_MACHINE` that exist only while Windows waits for a restart. */
const WINDOWS_REBOOT_KEYS = {
  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending": {
    name: "Windows",
    reason: "component updates wait for a restart",
  },
  "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired": {
    name: "Windows Update",
    reason: "updates wait for a restart",
  },
} satisfies Record<string, RestartProgram>;
const SESSION_MANAGER = String.raw`SYSTEM\CurrentControlSet\Control\Session Manager`;
const HKEY_LOCAL_MACHINE = -0x7f_ff_ff_fe;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x10_00;
const PROCESS_NAME_NATIVE = 1;
const RRF_RT_REG_MULTI_SZ = 0x20;
const KEY_READ = 0x2_00_19;
/** Idle has no program and opens for nobody. */
const IDLE_PID = 0;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");
const fromWide = (buffer: Uint16Array, length: number) =>
  new TextDecoder("utf-16le").decode(buffer.subarray(0, length));

/** kernel32, loaded on first use like libproc on macOS. */
async function kernel32() {
  const { dlopen, FFIType } = await import("bun:ffi");
  return dlopen("kernel32.dll", {
    K32EnumProcesses: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    QueryFullProcessImageNameW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    QueryDosDeviceW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
  }).symbols;
}
type Kernel32 = Awaited<ReturnType<typeof kernel32>>;

/** `\Device\HarddiskVolume3\x` → `C:\x`, or `undefined` for a volume without a drive letter. */
function win32Paths(symbols: Kernel32) {
  const target = new Uint16Array(1024);
  const devices = new Map([[String.raw`\device\mup`, "\\"]]);
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    const length = symbols.QueryDosDeviceW(wide(`${letter}:`), target, target.length);
    const device = fromWide(target, length).split("\0")[0] ?? "";
    if (device !== "") {
      devices.set(device.toLowerCase(), `${letter}:`);
    }
  }
  return (native: string) => {
    const device = native.split("\\", 3).join("\\").toLowerCase();
    const drive = devices.get(device);
    return drive === undefined ? undefined : `${drive}${native.slice(device.length)}`;
  };
}

/** Every process ID, with a buffer grown until it holds them all. */
function processIds(symbols: Kernel32) {
  for (let pids = new Uint32Array(1024); ; pids = new Uint32Array(pids.length * 2)) {
    const used = new Uint32Array(1);
    if (symbols.K32EnumProcesses(pids, pids.byteLength, used) === 0) {
      throw new Error("EnumProcesses failed");
    }
    if (used[0] !== pids.byteLength) {
      return pids.subarray(0, (used[0] ?? 0) / pids.BYTES_PER_ELEMENT);
    }
  }
}

/**
 * Every process this user can open. `QueryFullProcessImageNameW` gives the path a process's
 * program file has now, which follows a rename, and with `PROCESS_NAME_NATIVE` the path it was
 * opened from, which does not.
 */
async function windowsProcessesOnSystem() {
  const symbols = await kernel32();
  const win32Path = win32Paths(symbols);
  const name = new Uint16Array(32_768);
  const size = new Uint32Array(1);
  const imageName = (handle: NonNullable<ReturnType<Kernel32["OpenProcess"]>>, flags: number) => {
    size[0] = name.length;
    return symbols.QueryFullProcessImageNameW(handle, flags, name, size) === 0
      ? undefined
      : fromWide(name, size[0] ?? 0);
  };
  const processes: WindowsProcess[] = [];
  let allUsers = true;
  for (const pid of processIds(symbols)) {
    const handle = symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (handle === null) {
      allUsers &&= pid === IDLE_PID;
      continue;
    }
    // System, Registry and other kernel processes have no program file.
    const [path, native] = [imageName(handle, 0), imageName(handle, PROCESS_NAME_NATIVE)];
    symbols.CloseHandle(handle);
    if (path !== undefined && native !== undefined) {
      processes.push({ pid, launchPath: win32Path(native), path });
    }
  }
  return { processes, allUsers };
}

/** The pending renames and reboot keys, which any user may read. */
async function windowsRebootOnSystem() {
  const { dlopen, FFIType } = await import("bun:ffi");
  const { symbols } = dlopen("advapi32.dll", {
    RegGetValueW: {
      args: [
        FFIType.i64,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.u32,
        FFIType.ptr,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    RegOpenKeyExW: {
      args: [FFIType.i64, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
    RegCloseKey: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const multiString = (value: string) => {
    const bytes = new Uint32Array(1);
    const read = (data: Uint8Array | null) =>
      symbols.RegGetValueW(
        HKEY_LOCAL_MACHINE,
        wide(SESSION_MANAGER),
        wide(value),
        RRF_RT_REG_MULTI_SZ,
        null,
        data,
        bytes,
      );
    // A missing value is the usual case: nothing waits.
    if (read(null) !== 0) {
      return [];
    }
    const data = new Uint8Array(bytes[0] ?? 0);
    return read(data) === 0
      ? Buffer.from(data.buffer, 0, bytes[0]).toString("utf16le").split("\0")
      : [];
  };
  const key = new BigUint64Array(1);
  const rebootKeys = Object.keys(WINDOWS_REBOOT_KEYS).filter((path) => {
    if (symbols.RegOpenKeyExW(HKEY_LOCAL_MACHINE, wide(path), 0, KEY_READ, key) !== 0) {
      return false;
    }
    symbols.RegCloseKey(key[0] ?? 0n);
    return true;
  });
  return {
    pendingRenames: [
      ...multiString("PendingFileRenameOperations"),
      ...multiString("PendingFileRenameOperations2"),
    ],
    rebootKeys,
  };
}

async function windowsSnapshotOnSystem(): Promise<WindowsSnapshot> {
  const [found, reboot] = await Promise.all([windowsProcessesOnSystem(), windowsRebootOnSystem()]);
  return { ...found, ...reboot };
}

/** `*1\??\C:\x`, `!\??\C:\x` and `\??\C:\x` all name `C:\x`. */
const pendingPath = (entry: string) => {
  const start = entry.indexOf("\\??\\");
  return start === -1 ? entry : entry.slice(start + "\\??\\".length);
};

/**
 * Files that wait for a restart to replace them, one row per directory. A delete only removes a
 * leftover, such as a program an update moved aside, so it needs no restart; nor does a rename
 * whose new file is gone, which Windows leaves behind once it replaced the file another way.
 */
async function pendingReplacements(
  entries: ReadonlyArray<string>,
  exists: (path: string) => Promise<boolean>,
): Promise<RestartProgram[]> {
  const pairs = Array.from({ length: Math.floor(entries.length / 2) }, (_, index) =>
    entries.slice(index * 2, index * 2 + 2).map(pendingPath),
  );
  const waiting = await Promise.all(
    pairs.map(async ([source = "", destination = ""]) =>
      source !== "" && destination !== "" && (await exists(source)) ? [destination] : [],
    ),
  );
  const byDirectory = new Map<string, string[]>();
  for (const path of waiting.flat()) {
    const directory = win32.dirname(path);
    byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), win32.basename(path)]);
  }
  return [...byDirectory].map(([directory, files]) => ({
    name: directory,
    reason: `${files.length === 1 ? files[0] : `${files.length} files`} replaced at restart`,
  }));
}

/** A Scoop app's running and current versions, when `current` now points at another one. */
async function scoopVersions(path: string, resolve: (path: string) => Promise<string>) {
  const [, app, running] = /^(.+\\apps\\[^\\]+)\\([^\\]+)\\/i.exec(path) ?? [];
  if (app === undefined || running === undefined || running.toLowerCase() === "current") {
    return undefined;
  }
  const installed = await resolve(`${app}\\current`).then(win32.basename, () => undefined);
  return installed === undefined || installed.toLowerCase() === running.toLowerCase()
    ? undefined
    : { running, installed };
}

/**
 * Windows programs still running code an update replaced. Windows refuses to delete or overwrite
 * a running program but lets it be renamed, so updaters that replace one, such as `self-update`,
 * move it aside: its program file's path no longer matches the one it started from. Scoop
 * instead points the app's `current` junction at a new version's directory. Also the files
 * Windows replaces at the next restart, and the servicing keys that ask for one.
 */
async function findWindowsRestarts(options: FindRestartsOptions): Promise<RestartsSection> {
  const changedAt = options.changedAt ?? changedAtOnDisk;
  const resolve = options.realpath ?? realpath;
  const snapshot = await (options.windowsSnapshot ?? windowsSnapshotOnSystem)();
  const ownPid = options.pid ?? process.pid;
  const exists = async (path: string) =>
    (await changedAt(path).catch(() => Number.NEGATIVE_INFINITY)) !== undefined;
  const findings = await Promise.all(
    snapshot.processes.map(async ({ pid, launchPath, path }): Promise<Finding[]> => {
      if (pid === ownPid) {
        return [];
      }
      if (launchPath !== undefined && launchPath.toLowerCase() !== path.toLowerCase()) {
        return [
          {
            pid,
            path: launchPath,
            reason: (await exists(launchPath))
              ? "program file replaced since start"
              : "program file moved since start",
          },
        ];
      }
      const versions = await scoopVersions(path, resolve);
      return versions === undefined
        ? []
        : [{ pid, path, ...versions, reason: "newer Scoop version installed" }];
    }),
  );
  const reboot = [
    ...Object.entries(WINDOWS_REBOOT_KEYS).flatMap(([key, row]) =>
      snapshot.rebootKeys.includes(key) ? [row] : [],
    ),
    ...(await pendingReplacements(snapshot.pendingRenames, exists)),
  ];
  return {
    reboot_required: reboot.length > 0,
    all_users: snapshot.allUsers,
    programs: [...reboot, ...programs(findings.flat(), [], windowsName)],
  };
}

/** Programs still running code an update replaced. */
export async function findRestarts(options: FindRestartsOptions = {}): Promise<RestartsSection> {
  const platform = options.platform ?? hostPlatform();
  if (platform === "linux" || platform === "nixos") {
    return findLinuxRestarts(options);
  }
  return platform === "macos" ? findMacosRestarts(options) : findWindowsRestarts(options);
}

/**
 * macOS programs of this user still running code an update replaced: apps whose bundle version
 * changed since launch, Homebrew formulae whose linked version moved on, programs from a Nix
 * generation a switch replaced, and executables removed or rewritten after their process started.
 */
async function findMacosRestarts(options: FindRestartsOptions): Promise<RestartsSection> {
  const run = options.run ?? runCommand;
  const changedAt = options.changedAt ?? changedAtOnDisk;
  const resolve = options.realpath ?? realpath;
  const closures = startNixClosures(run, options.nixGenerations ?? nixGenerationsOnDisk);
  const processes = await userProcesses(
    run,
    options.executablePath ?? (await kernelExecutablePath()),
    options.uid ?? process.getuid?.() ?? -1,
    options.pid ?? process.pid,
  );
  const pids = new Set(processes.map((entry) => entry.pid));
  // Outermost bundles first, so an app's own versions win over its helpers'.
  const apps = (await launchedApps(run))
    .filter((app) => pids.has(app.pid))
    .toSorted((a, b) => a.bundle.length - b.bundle.length);
  const changes = new Map(
    [...new Set(processes.map((entry) => entry.path))].map((path) => [
      path,
      // A file this user may not stat, such as one in a privacy-protected folder, counts as unchanged.
      changedAt(path).catch(() => Number.NEGATIVE_INFINITY),
    ]),
  );
  const fileFindings = await Promise.all(
    processes.map(async (entry) =>
      fileFinding(
        entry,
        await changes.get(entry.path),
        await homebrewVersions(entry.path, resolve),
      ),
    ),
  );
  const findings = [
    ...(await appVersionFindings(apps, run)),
    ...fileFindings.filter((finding) => finding !== undefined),
    ...(await staleNixFindings(processes, closures, resolve, options.nixProfileRoots)),
  ];
  return { programs: programs(findings, apps, unixName) };
}

/** Passes everything to `session` and keeps the last summary, so a later one can extend it. */
function recordingSummary(session: StatusSession) {
  let last: string | undefined;
  const recording: StatusSession = {
    get cancelled() {
      return session.cancelled;
    },
    get phaseLabel() {
      return session.phaseLabel;
    },
    begin: session.begin,
    phase: session.phase,
    step: session.step,
    progress: session.progress,
    report: session.report,
    blocked: session.blocked,
    resume: session.resume,
    idle: session.idle,
    cancel: session.cancel,
    alert: session.alert,
    close: session.close,
    summary: (message, hasErrors) => {
      last = message;
      session.summary(message, hasErrors);
    },
  };
  return { recording, last: () => last };
}

/**
 * After a command that may have replaced running programs, list the ones still on old code and
 * name them in the final status. The status stays `done`, since the command itself succeeded; a
 * summary the command set, such as a partial apply, keeps its outcome and gains the list. A failed
 * check only warns.
 */
export const restartsAfterRun =
  (find: () => Promise<RestartsSection | undefined> = findRestarts) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    restartsChecked(find)(self).pipe(Effect.map(([result]) => result));

/** `restartsAfterRun`, also returning the section it found, or `undefined` when the check failed. */
export const restartsChecked =
  (find: () => Promise<RestartsSection | undefined> = findRestarts) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const session = yield* ProgramStatus;
      const { recording, last } = recordingSummary(session);
      const result = yield* self.pipe(Effect.provideService(ProgramStatus, recording));
      const section = yield* tryPromise(find).pipe(
        Effect.tap((found) => {
          const summary = found === undefined ? undefined : restartsSummary(found);
          if (found === undefined || summary === undefined) {
            return Effect.void;
          }
          session.summary(`${last() ?? "Done"} · ${summary}`);
          return Console.log(["", ...formatRestarts(found)].join("\n"));
        }),
        Effect.catchCause((cause) =>
          Console.error(
            ui.warning(
              `Could not check for programs to restart: ${errorMessage(Cause.squash(cause))}`,
            ),
          ).pipe(Effect.as(undefined)),
        ),
      );
      return [result, section] as const;
    });
