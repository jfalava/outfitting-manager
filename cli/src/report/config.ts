import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ConfigCommit, ConfigSection } from "@outfitting/contract";
import { Cause, Console, Effect, Schema } from "effect";

import { loadConfig } from "@/config";
import type { ManagerConfig } from "@/config/types";
import { tryPromise } from "@/effect";
import { errorMessage, isNotFound } from "@/errors";
import { runCommand } from "@/process";
import type { MeasureContext } from "@/report/context";
import { envValue } from "@/secrets";
import { ui } from "@/ui";

/** Commits listed in the `config` section; `behind` still counts all of them. */
const LISTED_COMMITS = 20;

/** Where the last successful switch or apply records the source revision it used. */
export function appliedConfigPath(home = homedir()): string {
  const stateHome = envValue("XDG_STATE_HOME") ?? join(home, ".local", "state");
  return join(stateHome, "outfitting", "applied-config.json");
}

const AppliedConfig = Schema.Struct({
  revision: Schema.String,
  applied_at: Schema.Int,
  dirty: Schema.Boolean,
});
type AppliedConfig = typeof AppliedConfig.Type;

const decodeApplied = Schema.decodeUnknownSync(Schema.fromJsonString(AppliedConfig));

/** The local Git checkout runs apply from, or undefined for a remote source or none. */
async function localCheckout(config: ManagerConfig): Promise<string | undefined> {
  const checkout =
    envValue("OUTFITTING_REPO") ??
    (config.source?.kind === "local" ? config.source.path : undefined);
  if (checkout === undefined) {
    return undefined;
  }
  try {
    await stat(join(checkout, ".git"));
    return checkout;
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

async function git(
  run: typeof runCommand,
  checkout: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  const result = await run("git", ["--no-optional-locks", "-C", checkout, ...args], {
    inherit: false,
    env,
  });
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

/** Record the checkout's revision, and whether it had uncommitted changes, as applied now. */
export async function recordAppliedConfig(
  config: ManagerConfig,
  options: { run?: typeof runCommand; path?: string; now?: number } = {},
): Promise<void> {
  const run = options.run ?? runCommand;
  const checkout = await localCheckout(config);
  if (checkout === undefined) {
    return;
  }
  const applied: AppliedConfig = {
    revision: (await git(run, checkout, ["rev-parse", "HEAD"])).trim(),
    applied_at: options.now ?? Date.now(),
    dirty: (await git(run, checkout, ["status", "--porcelain"])).trim().length > 0,
  };
  const path = options.path ?? appliedConfigPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(applied)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** Forget the applied revision, such as after a rollback to a system built from an unknown one. */
export async function forgetAppliedConfig(path = appliedConfigPath()): Promise<void> {
  await rm(path, { force: true });
}

const warnOnFailure = (action: string) =>
  Effect.catchCause((cause) =>
    Console.error(ui.warning(`Could not ${action}: ${errorMessage(Cause.squash(cause))}.`)),
  );

/** After a successful switch or apply, record the source revision it used. Only warns. */
export const recordAppliedAfterSuccess = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.tap(() =>
      tryPromise(async () => recordAppliedConfig(await loadConfig())).pipe(
        warnOnFailure("record the applied source revision"),
      ),
    ),
  );

/** After a successful rollback, forget the applied revision, which no longer describes the system. */
export const forgetAppliedAfterSuccess = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.tap(() =>
      tryPromise(() => forgetAppliedConfig()).pipe(warnOnFailure("forget the applied revision")),
    ),
  );

async function readApplied(path: string): Promise<AppliedConfig | undefined> {
  try {
    return decodeApplied(await readFile(path, "utf8"));
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

async function upstreamBranch(run: typeof runCommand, checkout: string) {
  try {
    const ref = await git(run, checkout, ["rev-parse", "--abbrev-ref", "@{upstream}"]);
    return ref.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Fetch without ever prompting for a password or a host key; returns why it failed, if it did. */
async function fetchUpstream(run: typeof runCommand, checkout: string) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: envValue("GIT_SSH_COMMAND") ?? "ssh -o BatchMode=yes",
  };
  try {
    await git(run, checkout, ["fetch", "--quiet"], env);
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

function parseCommit(line: string): ConfigCommit[] {
  const [sha, committed, ...subject] = line.split("\u001f");
  if (sha === undefined || committed === undefined) {
    return [];
  }
  return [{ sha, subject: subject.join("\u001f"), committed_at: Number(committed) * 1000 }];
}

/** Commits from `applied` to `upstream`: how many, and the newest few. */
async function commitsBehind(
  run: typeof runCommand,
  checkout: string,
  range: string,
): Promise<{ behind: number; commits: ConfigCommit[] }> {
  const count = await git(run, checkout, ["rev-list", "--count", range]);
  const log = await git(run, checkout, [
    "log",
    `--max-count=${LISTED_COMMITS}`,
    "--format=%H%x1f%ct%x1f%s",
    range,
  ]);
  return {
    behind: Number(count.trim()),
    commits: log.split("\n").filter(Boolean).flatMap(parseCommit),
  };
}

function appliedFacts(applied: AppliedConfig | undefined): Partial<ConfigSection> {
  return applied === undefined
    ? {}
    : {
        applied_revision: applied.revision,
        applied_at: applied.applied_at,
        applied_dirty: applied.dirty,
      };
}

async function countBehind(
  run: typeof runCommand,
  checkout: string,
  applied: AppliedConfig | undefined,
  upstream: string | undefined,
): Promise<Partial<ConfigSection>> {
  if (applied === undefined || upstream === undefined) {
    return {};
  }
  try {
    return await commitsBehind(run, checkout, `${applied.revision}..${upstream}`);
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/**
 * The `config` section: commits on the local checkout's upstream branch that the last switch or
 * apply did not include. Nothing for a remote source, which has no Git history.
 */
export async function measureConfig(
  context: MeasureContext,
  appliedPath = appliedConfigPath(),
): Promise<ConfigSection | undefined> {
  const checkout = await localCheckout(context.config);
  if (checkout === undefined) {
    return undefined;
  }
  const upstream = await upstreamBranch(context.run, checkout);
  const fetchError =
    context.refresh && upstream !== undefined
      ? await fetchUpstream(context.run, checkout)
      : undefined;
  const applied = await readApplied(appliedPath);
  let section: ConfigSection = {
    commits: [],
    ...appliedFacts(applied),
    ...(await countBehind(context.run, checkout, applied, upstream)),
    fetched: context.refresh && upstream !== undefined && fetchError === undefined,
  };
  if (upstream !== undefined) {
    section = { ...section, upstream };
  }
  if (fetchError !== undefined) {
    section = { ...section, error: fetchError };
  }
  return section;
}
