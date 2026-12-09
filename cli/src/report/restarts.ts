import { readdir, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";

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

/**
 * One program per app bundle or executable: an app and its helpers are one row, named after the
 * outermost bundle, with the app's own pid. A finding with versions says more than one without.
 */
function programs(
  findings: ReadonlyArray<Finding>,
  apps: ReadonlyArray<{ bundle: string; pid: number }>,
) {
  const byPath = new Map<string, RestartProgram>();
  for (const { path, pid, ...finding } of findings) {
    const end = path.indexOf(".app/");
    const key = end === -1 ? path : path.slice(0, end + ".app".length);
    const known = byPath.get(key);
    if (known === undefined || (known.running === undefined && finding.running !== undefined)) {
      byPath.set(key, {
        name: basename(key).replace(/\.app$/, ""),
        pid: apps.find((app) => app.bundle === key)?.pid ?? known?.pid ?? pid,
        path: key,
        ...finding,
      });
    }
  }
  return [...byPath.values()].toSorted((a, b) => a.name.localeCompare(b.name));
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

const NIX_PROFILE_ROOTS = [
  "/run/current-system/sw",
  `/etc/profiles/per-user/${userInfo().username}`,
  join(homedir(), ".nix-profile"),
  join(homedir(), ".local/state/nix/profiles/home-manager/home-path"),
];

/**
 * Programs running from a store path an older profile generation installed and the current ones
 * no longer do: a switch replaced or removed them. A store path no generation installed, such as a
 * dev shell's, is left alone. The installed build is the same file in a current profile.
 */
async function staleNixFindings(
  processes: ReadonlyArray<RunningProcess>,
  run: typeof runCommand,
  resolve: (path: string) => Promise<string>,
  options: Pick<FindRestartsOptions, "nixGenerations" | "nixProfileRoots">,
): Promise<Finding[]> {
  const fromStore = processes.flatMap((entry) => {
    const store = STORE_PATH.exec(entry.path)?.[0];
    return store === undefined ? [] : [{ entry, store }];
  });
  if (fromStore.length === 0) {
    return [];
  }
  const { current, old } = await (options.nixGenerations ?? nixGenerationsOnDisk)();
  const [now, before] = await Promise.all([closure(run, current), closure(run, old)]);
  const stale = fromStore.filter(({ store }) => before.has(store) && !now.has(store));
  return Promise.all(
    stale.map(async ({ entry, store }) => {
      const file = entry.path.slice(store.length);
      const builds = await Promise.all(
        (options.nixProfileRoots ?? NIX_PROFILE_ROOTS).map((root) =>
          resolve(`${root}${file}`).catch(() => undefined),
        ),
      );
      const installed = STORE_PATH.exec(builds.find((build) => build !== undefined) ?? "")?.[0];
      const finding: Finding = {
        pid: entry.pid,
        path: entry.path,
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
}

/**
 * macOS programs of this user still running code an update replaced: apps whose bundle version
 * changed since launch, Homebrew formulae whose linked version moved on, programs from a Nix
 * generation a switch replaced, and executables removed or rewritten after their process started.
 * `undefined` on other platforms.
 */
export async function findRestarts(
  options: FindRestartsOptions = {},
): Promise<RestartsSection | undefined> {
  if ((options.platform ?? hostPlatform()) !== "macos") {
    return undefined;
  }
  const run = options.run ?? runCommand;
  const changedAt = options.changedAt ?? changedAtOnDisk;
  const resolve = options.realpath ?? realpath;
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
    ...(await staleNixFindings(processes, run, resolve, options)),
  ];
  return { programs: programs(findings, apps) };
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
    Effect.gen(function* () {
      const session = yield* ProgramStatus;
      const { recording, last } = recordingSummary(session);
      const result = yield* self.pipe(Effect.provideService(ProgramStatus, recording));
      yield* tryPromise(find).pipe(
        Effect.flatMap((section) => {
          const summary = section === undefined ? undefined : restartsSummary(section);
          if (section === undefined || summary === undefined) {
            return Effect.void;
          }
          session.summary(`${last() ?? "Done"} · ${summary}`);
          return Console.log(["", ...formatRestarts(section)].join("\n"));
        }),
        Effect.catchCause((cause) =>
          Console.error(
            ui.warning(
              `Could not check for programs to restart: ${errorMessage(Cause.squash(cause))}`,
            ),
          ),
        ),
      );
      return result;
    });
