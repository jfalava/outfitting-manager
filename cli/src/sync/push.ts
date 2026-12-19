import { decodeResponse, isJsonValue, PushResponse, TAKE_OVER_HEADER } from "@outfitting/contract";
import { Console, Effect } from "effect";

import { tryPromise, toError } from "@/effect";
import { CliFailure } from "@/errors";
import { printLockfilePush, printNoLocalLockfiles } from "@/sync/display";
import {
  inferOutputPath,
  isGitTrackedFile,
  KNOWN_LOCKFILE_KINDS,
  normalizeSha256,
  resolveKindSelection,
} from "@/sync/files";
import { withThisMachineId } from "@/sync/machine";
import { requestEffect } from "@/sync/request";
import type { LockfileCredentials, PushLockfileOptions } from "@/sync/types";
import { ui } from "@/ui";

const pushOne = ({
  machine,
  kind,
  path,
  ifMatch: requestedIfMatch,
  takeOver,
  credentials,
}: {
  machine: string;
  kind: string;
  path: string;
  ifMatch?: string;
  takeOver?: boolean;
  credentials?: LockfileCredentials;
}) =>
  Effect.gen(function* () {
    const ifMatch = requestedIfMatch
      ? yield* Effect.try({
          try: () => normalizeSha256(requestedIfMatch),
          catch: toError,
        })
      : undefined;
    const file = Bun.file(path);

    if (!(yield* tryPromise(() => file.exists()))) {
      return yield* new CliFailure({ message: `File not found: ${path}` });
    }

    if (yield* tryPromise(() => isGitTrackedFile(path))) {
      return yield* new CliFailure({
        message: `Refusing to upload Git-tracked file: ${path}; KV is reserved for lock state that is not committed to Git.`,
      });
    }

    type RequestHeaders = Record<string, string>;
    const headers: RequestHeaders = {
      "Content-Type": "text/plain; charset=utf-8",
    };
    if (ifMatch) {
      headers["If-Match"] = `"${ifMatch}"`;
    }
    if (takeOver === true) {
      headers[TAKE_OVER_HEADER] = "true";
    }

    const body = yield* tryPromise(() => file.arrayBuffer());
    const response = yield* requestEffect(
      ["lockfiles", machine, kind],
      {
        method: "PUT",
        body,
        headers,
      },
      credentials,
    );
    const result = yield* tryPromise(async () => {
      const raw: unknown = await response.json();
      if (!isJsonValue(raw)) {
        throw new CliFailure({ message: "Worker returned an invalid push response." });
      }
      const decoded = decodeResponse(PushResponse, raw, "push");
      if (decoded === undefined) {
        throw new CliFailure({ message: "Worker returned an invalid push response." });
      }
      return decoded;
    });

    yield* printLockfilePush(machine, kind, result);
    return undefined;
  });

/**
 * Push lockfiles under `machine`, or, when it is omitted, under this machine's ID, read under
 * the machine ID lock so that `sync rename` cannot delete the ID before the push lands.
 */
export const pushLockfile = (options: PushLockfileOptions) => {
  const explicit = options.machine?.trim();
  return explicit === undefined || explicit.length === 0
    ? withThisMachineId((machine) => pushAs(machine, options))
    : pushAs(explicit, options);
};

const pushAs = (
  machine: string,
  { kind, path, ifMatch: requestedIfMatch, takeOver, credentials }: PushLockfileOptions,
) =>
  Effect.gen(function* () {
    const selection = resolveKindSelection(kind);
    if (selection.mode === "one") {
      if (path === undefined) {
        return yield* new CliFailure({
          message: `path is required when pushing kind "${selection.kind}".`,
        });
      }
      yield* pushOne({
        machine,
        kind: selection.kind,
        path,
        ifMatch: requestedIfMatch,
        takeOver,
        credentials,
      });
      return undefined;
    }

    if (path !== undefined) {
      return yield* new CliFailure({
        message: "path cannot be combined with kind all; each kind uses its default local path.",
      });
    }
    if (requestedIfMatch !== undefined) {
      return yield* new CliFailure({
        message: "--if-match cannot be combined with kind all.",
      });
    }

    let pushed = 0;
    for (const selectedKind of KNOWN_LOCKFILE_KINDS) {
      const localPath = inferOutputPath(selectedKind);
      if (localPath === undefined) {
        continue;
      }
      const file = Bun.file(localPath);
      if (!(yield* tryPromise(() => file.exists()))) {
        continue;
      }
      if (yield* tryPromise(() => isGitTrackedFile(localPath))) {
        yield* Console.log(ui.muted(`Skipped Git-tracked ${selectedKind} at ${localPath}.`));
        continue;
      }
      yield* pushOne({ machine, kind: selectedKind, path: localPath, takeOver, credentials });
      pushed += 1;
    }

    if (pushed === 0) {
      yield* printNoLocalLockfiles(machine, KNOWN_LOCKFILE_KINDS);
    }
    return undefined;
  });
