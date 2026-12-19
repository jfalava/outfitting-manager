import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { Effect } from "effect";

import { loadConfig } from "@/config";
import { machineStateDir } from "@/config/paths";
import { tryPromise } from "@/effect";
import { isNotFound } from "@/errors";

/**
 * Resolve the machine id for lockfile commands.
 * Explicit CLI value wins; otherwise OUTFITTING_MACHINE_ID → config.toml → auto.
 */
export const resolveLockfileMachine = (machine?: string) =>
  tryPromise(async () => {
    const explicit = machine?.trim();
    if (explicit !== undefined && explicit.length > 0) {
      return explicit;
    }
    const config = await loadConfig();
    return config.machineId;
  });

export function machineIdLockPath(): string {
  return join(machineStateDir(), "machine-id.lock");
}

interface LockOwner {
  pid: number;
  /** When this machine booted, in milliseconds since the epoch. */
  boot: number;
  token: string;
}

const LOCK_WAIT_MS = 2 * 60 * 1000;
const POLL_MS = 100;
/** How far two readings of the boot time may drift apart and still name the same boot. */
const BOOT_TOLERANCE_MS = 60 * 1000;
/** A lock directory still without an owner after this long lost its holder while it was taking it. */
const OWNERLESS_STALE_MS = 10 * 1000;

const bootTime = () => Date.now() - uptime() * 1000;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
}

async function readOwner(dir: string): Promise<LockOwner | undefined> {
  try {
    const owner: unknown = JSON.parse(await readFile(join(dir, "owner.json"), "utf8"));
    if (
      typeof owner === "object" &&
      owner !== null &&
      "pid" in owner &&
      typeof owner.pid === "number" &&
      "boot" in owner &&
      typeof owner.boot === "number" &&
      "token" in owner &&
      typeof owner.token === "string"
    ) {
      return { pid: owner.pid, boot: owner.boot, token: owner.token };
    }
    return undefined;
  } catch {
    // Missing or half written: its holder is still writing it, or died doing so.
    return undefined;
  }
}

/** Whether the lock's holder is gone: its process ended, or the machine rebooted since. */
async function isStale(dir: string, owner: LockOwner | undefined): Promise<boolean> {
  if (owner === undefined) {
    try {
      return Date.now() - (await stat(dir)).mtimeMs > OWNERLESS_STALE_MS;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }
  return Math.abs(owner.boot - bootTime()) > BOOT_TOLERANCE_MS || !isRunning(owner.pid);
}

/** Move a stale lock aside and delete it; put it back if it turns out to be another's new lock. */
async function breakLock(dir: string, stale: LockOwner | undefined, token: string): Promise<void> {
  const aside = `${dir}.stale-${token}`;
  try {
    await rename(dir, aside);
  } catch (error) {
    if (isNotFound(error)) {
      return;
    }
    throw error;
  }
  const moved = await readOwner(aside);
  if (moved !== undefined && moved.token !== stale?.token) {
    // Another waiter broke it first and took the lock since: give it back.
    await rename(aside, dir).catch(() => undefined);
    return;
  }
  await rm(aside, { recursive: true, force: true });
}

async function acquireLock(dir: string): Promise<string> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  await mkdir(dirname(dir), { recursive: true, mode: 0o700 });
  for (;;) {
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
        throw error;
      }
      const owner = await readOwner(dir);
      if (await isStale(dir, owner)) {
        await breakLock(dir, owner, token);
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for the machine ID lock at ${dir}, held by process ${owner?.pid ?? "unknown"}. If no outfitting-manager is running, delete it and try again.`,
          { cause: error },
        );
      }
      await sleep(POLL_MS);
      continue;
    }
    try {
      const owner: LockOwner = { pid: process.pid, boot: bootTime(), token };
      await writeFile(join(dir, "owner.json"), JSON.stringify(owner), { mode: 0o600 });
      return token;
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }
}

async function releaseLock(dir: string, token: string): Promise<void> {
  if ((await readOwner(dir))?.token === token) {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Run `effect` holding the machine ID lock, which keeps a write under this machine's ID from
 * interleaving with `sync rename` changing that ID: the rename holds it from writing machine_id
 * to deleting the old ID, and each write from reading machine_id to its request's answer.
 */
export const withMachineIdLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    tryPromise(() => acquireLock(machineIdLockPath())),
    () => effect,
    (token) => Effect.ignore(tryPromise(() => releaseLock(machineIdLockPath(), token))),
  );

/** Run `use` with this machine's ID, read under the machine ID lock and held until `use` ends. */
export const withThisMachineId = <A, E, R>(use: (machine: string) => Effect.Effect<A, E, R>) =>
  withMachineIdLock(resolveLockfileMachine().pipe(Effect.flatMap(use)));
