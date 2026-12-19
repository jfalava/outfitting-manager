import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  decodeResponse,
  FLEET_MACHINE_ID,
  isJsonValue,
  StatusResponse,
} from "@outfitting/contract";
import type { DeleteMachineBody } from "@outfitting/contract";
import { Console, Effect, Schema } from "effect";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { loadConfig, MACHINE_ID_PATTERN, suggestMachineIds } from "@/config";
import type { ManagerConfig } from "@/config";
import { machineStateDir } from "@/config/paths";
import { publishValidatedConfig } from "@/config/write";
import { tryPromise } from "@/effect";
import { CliFailure, isNotFound } from "@/errors";
import { envValue } from "@/secrets";
import { fetchLockfileKinds } from "@/sync/list";
import { withMachineIdLock } from "@/sync/machine";
import { quotedHash, requestEffect, WorkerResponseError } from "@/sync/request";
import { ui } from "@/ui";
import { hasNixRecovery } from "@/update/nix/recovery";

/** A rename that started: its old and new machine IDs, and what it copied so far. */
interface PendingRename {
  from: string;
  to: string;
  /** The hash of each lockfile kind as last copied from `from` to `to`, by kind. */
  copied: Record<string, string>;
}

export interface RenameMachineOptions {
  /** The new ID; omitted, the Tailscale machine name or a pending rename's target. */
  target?: string;
  stateRoot?: string;
  configPath?: string;
  pendingPath?: string;
  recoveryDir?: string;
  suggest?: () => Promise<string[]>;
}

export function pendingRenamePath(home = homedir()): string {
  return join(machineStateDir(home), "rename");
}

async function readPendingRename(path: string): Promise<PendingRename | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
  const [from, to, ...copies] = contents.trim().split("\n");
  if (from === undefined || to === undefined) {
    throw new Error(`${path} does not record a rename. Delete it and run the rename again.`);
  }
  const copied: Record<string, string> = {};
  for (const line of copies) {
    const space = line.lastIndexOf(" ");
    copied[line.slice(0, space)] = line.slice(space + 1);
  }
  return { from, to, copied };
}

async function writePendingRename(
  path: string,
  { from, to, copied }: PendingRename,
): Promise<void> {
  const copies = Object.entries(copied).map(([kind, hash]) => `${kind} ${hash}\n`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${from}\n${to}\n${copies.join("")}`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

/** What a rename prints, shared with `debug output`. */
export const renameOutput = {
  copied: (from: string, to: string, kind: string) =>
    ui.success(`Copied ${from}/${kind} to ${to}/${kind}.`),
  configured: (configPath: string, to: string) =>
    ui.success(`Set machine_id = "${to}" in ${configPath}.`),
  managedConfig: (configPath: string, from: string, to: string) =>
    ui.warning(
      `${configPath} is a symlink, so its owner must change it. Set machine_id = "${to}" in this machine's outfitting.json, apply it, then run 'outfitting-manager sync rename' again to delete ${from}.`,
    ),
  renamed: (from: string, to: string) => ui.success(`Renamed ${from} to ${to}.`),
};

const fail = (message: string) => Effect.fail(new CliFailure({ message }));

/** The new ID: the one asked for, the unfinished rename's, or the first suggestion. */
const chooseTarget = (options: RenameMachineOptions, pending: PendingRename | undefined) =>
  Effect.gen(function* () {
    const target = options.target ?? pending?.to;
    if (target !== undefined) {
      return target;
    }
    const [first, ...others] = yield* tryPromise(options.suggest ?? (() => suggestMachineIds()));
    if (first === undefined) {
      return yield* fail(
        "Could not read a Tailscale or host name to suggest. Pass the new machine ID: outfitting-manager sync rename <id>.",
      );
    }
    yield* Console.log(ui.muted(`Using ${first}.`));
    for (const other of others) {
      yield* Console.log(
        ui.muted(`To use ${other} instead, run: outfitting-manager sync rename ${other}`),
      );
    }
    return first;
  });

/** Whether the Worker holds lockfiles or status for `machine`. */
const knownToWorker = (machine: string) =>
  Effect.gen(function* () {
    if ((yield* fetchLockfileKinds(machine)).length > 0) {
      return true;
    }
    const response = yield* requestEffect(["status"]);
    const raw: unknown = yield* tryPromise(() => response.json());
    const status = isJsonValue(raw) ? decodeResponse(StatusResponse, raw, "status") : undefined;
    if (status === undefined) {
      return yield* fail("Worker returned an invalid status response.");
    }
    return status.machines.some((entry) => entry.machine === machine);
  });

/** Refuse a rename that would collide, could not be stored, or would orphan local state. */
const checkNewRename = (from: string, to: string, options: RenameMachineOptions) =>
  Effect.gen(function* () {
    if (!MACHINE_ID_PATTERN.test(to)) {
      return yield* fail(
        `${to} is not a machine ID. Use letters, digits, '.', '_', '-' or ':', starting with a letter or digit.`,
      );
    }
    if (to === from) {
      return yield* fail(`This machine is already ${from}.`);
    }
    if (to === FLEET_MACHINE_ID) {
      return yield* fail(`${FLEET_MACHINE_ID} holds fleet-wide state and cannot name a machine.`);
    }
    if (yield* tryPromise(() => hasNixRecovery(options.recoveryDir))) {
      return yield* fail(
        `A Nix recovery checkpoint for ${from} is pending. Finish it with 'outfitting-manager recover nix' (or abandon it with --clear) before renaming.`,
      );
    }
    if (yield* knownToWorker(to)) {
      return yield* fail(`The Worker already has data for ${to}; pick another machine ID.`);
    }
    return undefined;
  });

const isStatus = (status: number) => (error: unknown) =>
  Schema.is(WorkerResponseError)(error) && error.status === status;

/** The current version of `machine`'s `kind` lockfile and its hash, or undefined without one. */
const readHead = (machine: string, kind: string) =>
  requestEffect(["lockfiles", machine, kind]).pipe(
    Effect.flatMap((response) =>
      tryPromise(async () => {
        const hash = quotedHash(response.headers.get("ETag"));
        if (hash === undefined) {
          throw new Error(`The Worker sent ${machine}/${kind} without a SHA-256 ETag.`);
        }
        return { body: new Uint8Array(await response.arrayBuffer()), hash };
      }),
    ),
    Effect.catchIf(isStatus(404), () => Effect.undefined),
  );

/**
 * Copy each current lockfile of `from` to `to`, and return their hashes by kind. A kind copied
 * before is copied again when `from` changed since and `to` did not: a command that read the old
 * ID before the rename may have pushed to it. History stays behind with the old ID.
 */
const copyLockfiles = (pending: PendingRename, pendingPath: string) =>
  Effect.gen(function* () {
    const { from, to, copied } = pending;
    const conflict = (kind: string) =>
      fail(
        `Both ${from}/${kind} and ${to}/${kind} changed after the rename copied it. Push the one to keep to both IDs (OUTFITTING_MACHINE_ID picks the ID for 'outfitting-manager sync push'), then run 'outfitting-manager sync rename' again.`,
      );
    const heads: Record<string, string> = {};
    for (const kind of yield* fetchLockfileKinds(from)) {
      const source = yield* readHead(from, kind);
      if (source === undefined) {
        continue;
      }
      heads[kind] = source.hash;
      const target = yield* readHead(to, kind);
      if (target?.hash !== source.hash) {
        const base = copied[kind];
        if (target !== undefined && target.hash !== base) {
          return yield* conflict(kind);
        }
        const contentType = "text/plain; charset=utf-8";
        yield* requestEffect(["lockfiles", to, kind], {
          method: "PUT",
          body: source.body,
          headers:
            base === undefined
              ? { "Content-Type": contentType }
              : { "Content-Type": contentType, "If-Match": `"${base}"` },
        }).pipe(Effect.catchIf(isStatus(412), () => conflict(kind)));
        yield* Console.log(renameOutput.copied(from, to, kind));
      }
      copied[kind] = source.hash;
      yield* tryPromise(() => writePendingRename(pendingPath, pending));
    }
    return heads;
  });

/**
 * Set `machine_id` in config.toml. Returns false, changing nothing, when the file is a symlink:
 * on Home Manager machines it is generated from outfitting.json, which must change instead.
 */
async function writeMachineId(config: ManagerConfig, machineId: string): Promise<boolean> {
  if ((await lstat(config.configPath)).isSymbolicLink()) {
    return false;
  }
  const contents = await readFile(config.configPath, "utf8");
  const document = { ...parseToml(contents), machine_id: machineId };
  await publishValidatedConfig(
    config.stateRoot,
    config.configPath,
    `${stringifyToml(document).trimEnd()}\n`,
    { expectedExistingContents: contents },
  );
  return true;
}

/** Delete `from` from the Worker, unless its lockfiles changed since they were copied. */
const forgetOldId = (from: string, heads: DeleteMachineBody["heads"]) =>
  requestEffect(["machines", from], {
    method: "DELETE",
    body: new TextEncoder().encode(JSON.stringify({ heads } satisfies DeleteMachineBody)),
    headers: { "Content-Type": "application/json" },
  }).pipe(
    Effect.catchIf(isStatus(404), () =>
      fail("The Worker cannot delete machines yet; deploy the API first."),
    ),
    Effect.catchIf(isStatus(412), () =>
      fail(
        `${from} changed while it was being renamed, so it was kept. Run 'outfitting-manager sync rename' again to copy the change.`,
      ),
    ),
  );

const loadRenameConfig = (options: RenameMachineOptions) =>
  Effect.gen(function* () {
    if (envValue("OUTFITTING_MACHINE_ID") !== undefined) {
      return yield* fail(
        "OUTFITTING_MACHINE_ID sets this machine's ID; change it there instead of renaming.",
      );
    }
    const config = yield* tryPromise(() =>
      loadConfig({ stateRoot: options.stateRoot, configPath: options.configPath }),
    );
    const exists = yield* tryPromise(() =>
      lstat(config.configPath).then(
        () => true,
        (error: unknown) => (isNotFound(error) ? false : Promise.reject(error)),
      ),
    );
    if (!exists) {
      return yield* fail(
        `No config.toml at ${config.configPath}. Run 'outfitting-manager config' first.`,
      );
    }
    return config;
  });

/**
 * Move this machine to a new ID: copy its current lockfiles to the new ID, write `machine_id` to
 * config.toml, then delete the old ID from the Worker. A rename that stops part way is recorded
 * in state, and running `sync rename` again finishes it.
 */
export const renameMachine = (options: RenameMachineOptions = {}) =>
  Effect.gen(function* () {
    const config = yield* loadRenameConfig(options);
    const pendingPath = options.pendingPath ?? pendingRenamePath();
    const pending = yield* tryPromise(() => readPendingRename(pendingPath));
    const to = yield* chooseTarget(options, pending);
    if (pending !== undefined && pending.to !== to) {
      return yield* fail(
        `The rename from ${pending.from} to ${pending.to} is unfinished. Run 'outfitting-manager sync rename ${pending.to}' to finish it first.`,
      );
    }
    const from = pending?.from ?? config.machineId;
    if (config.machineId !== from && config.machineId !== to) {
      return yield* fail(
        `config.toml names ${config.machineId}, but the unfinished rename is from ${from} to ${to}.`,
      );
    }
    const started = pending ?? { from, to, copied: {} };
    if (pending === undefined) {
      yield* checkNewRename(from, to, options);
      yield* tryPromise(() => writePendingRename(pendingPath, started));
    }

    // Every run copies again what changed: until config.toml names the new ID, and for commands
    // that read it before, this machine may still push to the old one.
    const heads = yield* copyLockfiles(started, pendingPath);
    // Hold the machine ID lock from writing the new ID to deleting the old one: a push that read
    // the old ID then lands before the delete, which refuses, or reads the new ID after it.
    const deleted = yield* withMachineIdLock(
      Effect.gen(function* () {
        if (config.machineId === from) {
          if (!(yield* tryPromise(() => writeMachineId(config, to)))) {
            yield* Console.log(renameOutput.managedConfig(config.configPath, from, to));
            return false;
          }
          yield* Console.log(renameOutput.configured(config.configPath, to));
        }
        yield* forgetOldId(from, heads);
        return true;
      }),
    );
    if (!deleted) {
      return undefined;
    }
    yield* tryPromise(() => rm(pendingPath, { force: true }));
    yield* Console.log(renameOutput.renamed(from, to));
    return undefined;
  });
