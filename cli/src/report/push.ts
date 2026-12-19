import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import {
  decodeResponse,
  isJsonValue,
  STATUS_SCHEMA,
  StatusPush,
  StatusPushResponse,
  TAKE_OVER_HEADER,
} from "@outfitting/contract";
import { Effect, Schema } from "effect";

import { machineStateDir } from "@/config/paths";
import { tryPromise } from "@/effect";
import { CliFailure, isNotFound } from "@/errors";
import { configuredCredentials } from "@/sync/keychain";
import { withThisMachineId } from "@/sync/machine";
import { requestEffect } from "@/sync/request";

import packageJson from "../../package.json" with { type: "json" };

/** Sections by name, each as this machine last measured it. */
export type Sections = StatusPush["sections"];

/** Where the latest measurement of every section waits until a push reaches the Worker. */
export function savedStatusPath(home = homedir()): string {
  return join(machineStateDir(home), "status.json");
}

const decodeSaved = Schema.decodeUnknownSync(StatusPush);

/** The saved sections, or none when the file is missing or from an incompatible CLI. */
async function readSaved(path: string): Promise<Sections> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return {};
    }
    throw error;
  }
  try {
    return decodeSaved(JSON.parse(contents)).sections;
  } catch {
    return {};
  }
}

/** Each section's newest measurement from either side. */
export function mergeSections(saved: Sections, fresh: Sections): Sections {
  const names = new Set([...Object.keys(saved), ...Object.keys(fresh)]);
  return Object.fromEntries(
    [...names].flatMap((name) => {
      const [older, newer] = [saved[name], fresh[name]];
      const newest =
        older === undefined || (newer !== undefined && newer.measured_at > older.measured_at)
          ? newer
          : older;
      return newest === undefined ? [] : [[name, newest]];
    }),
  );
}

/** Save `fresh` with every earlier section, and return the whole snapshot to push. */
async function saveSections(path: string, fresh: Sections): Promise<StatusPush> {
  const snapshot: StatusPush = {
    schema: STATUS_SCHEMA,
    cli_version: packageJson.version,
    sections: mergeSections(await readSaved(path), fresh),
  };
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
  return snapshot;
}

export interface PushStatusOptions {
  takeOver?: boolean;
  savedPath?: string;
  timeoutMs?: number;
}

export type PushStatusResult =
  | { status: "unconfigured"; machine: string }
  | { status: "pushed"; machine: string; response: StatusPushResponse };

/**
 * Save the fresh sections, then push every saved section to the Worker, so sections a failed
 * push left behind arrive with the next one. Never prompts: without a configured Worker URL and
 * token, it saves and stops.
 */
export const pushStatus = (fresh: Sections, options: PushStatusOptions = {}) =>
  Effect.gen(function* () {
    const snapshot = yield* tryPromise(() =>
      saveSections(options.savedPath ?? savedStatusPath(), fresh),
    );
    // Read the machine ID under the machine ID lock, so `sync rename` cannot delete it before
    // this push lands and bring it back.
    return yield* withThisMachineId((machine) =>
      Effect.gen(function* () {
        const credentials = yield* tryPromise(configuredCredentials);
        if (credentials === undefined) {
          return { status: "unconfigured", machine } satisfies PushStatusResult;
        }
        type RequestHeaders = Record<string, string>;
        const headers: RequestHeaders = { "Content-Type": "application/json" };
        if (options.takeOver === true) {
          headers[TAKE_OVER_HEADER] = "true";
        }
        const response = yield* requestEffect(
          ["status", machine],
          {
            method: "PUT",
            body: new TextEncoder().encode(JSON.stringify(snapshot)),
            headers,
            timeoutMs: options.timeoutMs,
          },
          credentials,
        );
        const raw: unknown = yield* tryPromise(() => response.json());
        const decoded = isJsonValue(raw)
          ? decodeResponse(StatusPushResponse, raw, "status push")
          : undefined;
        if (decoded === undefined) {
          return yield* new CliFailure({
            message: "Worker returned an invalid status push response.",
          });
        }
        return { status: "pushed", machine, response: decoded } satisfies PushStatusResult;
      }),
    );
  });
