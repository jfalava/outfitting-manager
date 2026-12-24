import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FLEET_MACHINE_ID } from "@outfitting/contract";
import type { NixComparison, NixInputBehind, NixSection } from "@outfitting/contract";
import { Cause, Console, Effect, Schema } from "effect";
import type { Terminal } from "effect";

import { configuredProfile } from "@/config";
import { physicalPath, resolveOutfittingRepo } from "@/config/repo";
import type { NixFlakeRepo } from "@/config/repo";
import { tryPromise } from "@/effect";
import { errorMessage } from "@/errors";
import type { CliFailure } from "@/errors";
import type { MeasureContext } from "@/report/context";
import { envValue } from "@/secrets";
import { configuredCredentials } from "@/sync/keychain";
import { quotedHash, requestEffect, WorkerResponseError } from "@/sync/request";
import type { LockfileCredentials } from "@/sync/types";
import { ui } from "@/ui";
import { resolveLinuxProfile } from "@/update/linux-source";
import { NIX_LOCK_KIND } from "@/update/nix/types";
import { updateNixLock } from "@/update/nix/update-lock";

/** The selected profile's Nix flake, or nothing when this machine does not build one. */
async function selectedFlake(context: MeasureContext): Promise<NixFlakeRepo | undefined> {
  const { config, platform } = context;
  const hasSource = config.source !== undefined || envValue("OUTFITTING_REPO") !== undefined;
  if (platform === "windows" || config.declarations === undefined || !hasSource) {
    return undefined;
  }
  const profile =
    platform === "macos"
      ? configuredProfile(config, "macos")
      : resolveLinuxProfile(config, undefined, platform);
  const repo = await resolveOutfittingRepo({ config, platform, profile });
  return repo.flakeKind === "none" ? undefined : repo;
}

/**
 * Update every input of `repo`'s flake into a scratch lock and push it as the fleet's newest lock.
 * Returns whether it was pushed: without a configured Worker it is only built.
 */
async function pushNewestLock(repo: NixFlakeRepo, run: MeasureContext["run"]): Promise<boolean> {
  const credentials = await Effect.runPromise(configuredCredentials);
  if (credentials === undefined) {
    return false;
  }
  const directory = await mkdtemp(join(tmpdir(), "outfitting-newest-lock-"));
  try {
    // Nix rejects lock paths under macOS's /tmp symlink.
    const outputLockPath = join(await physicalPath(directory), "flake.lock");
    // Replace the lock stored before the update, whatever it holds: this one is built from every
    // input's latest pin, and flake.nix may have dropped inputs the stored one still pins.
    const before = await Effect.runPromise(readFleetLock(credentials));
    await updateNixLock({ repo, outputLockPath, run });
    const body = await readFile(outputLockPath);
    return await Effect.runPromise(replaceFleetLock(body, before, credentials));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

interface StoredLock {
  readonly text: string;
  readonly hash: string;
}

/** The fleet's newest Nix lock and its hash, or undefined when the Worker has none. */
const readFleetLock = (credentials?: LockfileCredentials) =>
  requestEffect(["lockfiles", FLEET_MACHINE_ID, NIX_LOCK_KIND], {}, credentials).pipe(
    Effect.flatMap((response) =>
      tryPromise(async (): Promise<StoredLock> => {
        const hash = quotedHash(response.headers.get("ETag"));
        if (hash === undefined) {
          throw new Error("The fleet's newest Nix lock is missing a SHA-256 ETag.");
        }
        return { text: await response.text(), hash };
      }),
    ),
    Effect.catchIf(
      (cause) => Schema.is(WorkerResponseError)(cause) && cause.status === 404,
      () => Effect.undefined,
    ),
  );

/**
 * Store `body` as the fleet's newest Nix lock in place of `replacing`. When another machine
 * stored one since, compare again instead of overwriting it. Returns whether `body` was stored.
 */
const replaceFleetLock = (
  body: Buffer,
  replacing: StoredLock | undefined,
  credentials?: LockfileCredentials,
): Effect.Effect<boolean, WorkerResponseError | CliFailure | Terminal.QuitError> => {
  const contentType = "text/plain; charset=utf-8";
  return requestEffect(
    ["lockfiles", FLEET_MACHINE_ID, NIX_LOCK_KIND],
    {
      method: "PUT",
      body,
      headers:
        replacing === undefined
          ? { "Content-Type": contentType }
          : { "Content-Type": contentType, "If-Match": `"${replacing.hash}"` },
    },
    credentials,
  ).pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) => Schema.is(WorkerResponseError)(cause) && cause.status === 412,
      () => storeIfNewer(body, credentials),
    ),
  );
};

/** Store `body` as the fleet's newest Nix lock if it is newer than the stored one. */
const storeIfNewer = (body: Buffer, credentials?: LockfileCredentials) =>
  Effect.gen(function* () {
    const stored = yield* readFleetLock(credentials);
    if (stored !== undefined) {
      const comparison = compareNixLocks(body.toString("utf8"), stored.text);
      const newer =
        comparison.ahead.length > 0 &&
        comparison.behind.length === 0 &&
        comparison.missing.length === 0;
      if (!newer) {
        return false;
      }
    }
    return yield* replaceFleetLock(body, stored, credentials);
  });

/** A stored lockfile's text, or undefined when the Worker has none. */
export const readStoredLock = (machine: string, kind: string, credentials?: LockfileCredentials) =>
  requestEffect(["lockfiles", machine, kind], {}, credentials).pipe(
    Effect.flatMap((response) => tryPromise(() => response.text())),
    Effect.catchIf(
      (cause) => Schema.is(WorkerResponseError)(cause) && cause.status === 404,
      () => Effect.undefined,
    ),
  );

/**
 * Store the lock `nix update` just published as the fleet's newest Nix lock, when it is newer: all
 * Nix machines build from one flake, so it is the newest unless the stored one is later on some
 * input or comes from another flake. Only warns on failure, since the update already succeeded.
 */
export const promoteToNewestLock = (lockPath: string, credentials?: LockfileCredentials) =>
  Effect.gen(function* () {
    const body = yield* tryPromise(() => readFile(lockPath));
    if (yield* storeIfNewer(body, credentials)) {
      yield* Console.log(ui.muted("Stored it as the fleet's newest Nix lock."));
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Console.error(
        ui.warning(
          `Could not update the fleet's newest Nix lock: ${errorMessage(Cause.squash(cause))}`,
        ),
      ),
    ),
  );

/**
 * The `nix` section: which flake this machine builds and which stored lock `fleet` compares. A
 * report that refreshes and publishes also builds the newest lock for the whole fleet and pushes
 * it under the `outfitting` machine; all Nix machines build from one flake, so the newest wins.
 */
export async function measureNix(context: MeasureContext): Promise<NixSection | undefined> {
  const repo = await selectedFlake(context);
  if (repo === undefined) {
    return undefined;
  }
  return {
    flake: repo.flakeKind,
    lock_kind: NIX_LOCK_KIND,
    newest_lock_pushed:
      context.refresh && context.publish ? await pushNewestLock(repo, context.run) : false,
  };
}

const Locked = Schema.Struct({
  rev: Schema.optionalKey(Schema.String),
  narHash: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.Finite),
});

const FlakeLock = Schema.Struct({
  root: Schema.String,
  nodes: Schema.Record(
    Schema.String,
    Schema.Struct({
      // A root input is a node name, or a `follows` path that another input pins.
      inputs: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      ),
      locked: Schema.optionalKey(Locked),
    }),
  ),
});

const decodeFlakeLock = Schema.decodeUnknownSync(Schema.fromJsonString(FlakeLock));

interface LockedInput {
  readonly pin: string;
  readonly modified?: number;
}

/** Each root input pinned by its own node, by input name. */
function rootInputs(lockText: string): Map<string, LockedInput> {
  const lock = decodeFlakeLock(lockText);
  const inputs = lock.nodes[lock.root]?.inputs ?? {};
  const pinned = new Map<string, LockedInput>();
  for (const [input, target] of Object.entries(inputs)) {
    const locked = typeof target === "string" ? lock.nodes[target]?.locked : undefined;
    const pin = locked?.rev ?? locked?.narHash;
    if (pin !== undefined) {
      pinned.set(
        input,
        locked?.lastModified === undefined ? { pin } : { pin, modified: locked.lastModified },
      );
    }
  }
  return pinned;
}

function inputBehind(input: string, locked: LockedInput, newest: LockedInput): NixInputBehind {
  let behind: NixInputBehind = { input, locked: locked.pin, newest: newest.pin };
  if (locked.modified !== undefined) {
    behind = { ...behind, locked_modified: Math.trunc(locked.modified) };
  }
  if (newest.modified !== undefined) {
    behind = { ...behind, newest_modified: Math.trunc(newest.modified) };
  }
  return behind;
}

/** Compare a machine's stored flake.lock with the fleet's newest one, root input by root input. */
export function compareNixLocks(machineLock: string, newestLock: string): NixComparison {
  const machine = rootInputs(machineLock);
  const newest = rootInputs(newestLock);
  const differing = [...newest].flatMap(([input, latest]) => {
    const locked = machine.get(input);
    return locked === undefined || locked.pin === latest.pin ? [] : [{ input, locked, latest }];
  });
  // A pin with a later lastModified than the newest lock's is ahead, which happens when this
  // machine updated after the newest lock was built. Without both dates the direction is unknown.
  const isAhead = ({ locked, latest }: (typeof differing)[number]) =>
    locked.modified !== undefined &&
    latest.modified !== undefined &&
    locked.modified > latest.modified;
  const behind = differing.flatMap((entry) =>
    isAhead(entry) ? [] : [inputBehind(entry.input, entry.locked, entry.latest)],
  );
  return {
    inputs: newest.size,
    behind: behind.toSorted((a, b) => a.input.localeCompare(b.input)),
    ahead: differing.flatMap((entry) => (isAhead(entry) ? [entry.input] : [])).toSorted(),
    missing: [...newest.keys()].filter((input) => !machine.has(input)).toSorted(),
    extra: [...machine.keys()].filter((input) => !newest.has(input)).toSorted(),
  };
}
