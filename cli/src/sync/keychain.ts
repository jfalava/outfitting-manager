import { Context, Effect } from "effect";

import { toError, tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { envValue, inAmpOrb, promptCredential, storedSecret } from "@/secrets";
import type { LockfileCredentials } from "@/sync/types";

const SECRET_SERVICE = "outfitting-sync";
const TOKEN_SECRET_NAME = "sync-token";
const URL_SECRET_NAME = "sync-url";

export function normalizeWorkerUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("Worker URL must be a valid URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Worker URL must use HTTPS to protect the API token.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Worker URL must not contain credentials, a query, or a fragment.");
  }

  return parsed.toString().replace(/\/$/, "");
}

export async function storeWorkerUrl(value: string): Promise<string> {
  const url = normalizeWorkerUrl(value);
  await Bun.secrets.set({
    service: SECRET_SERVICE,
    name: URL_SECRET_NAME,
    value: url,
  });
  return url;
}

/**
 * Credentials `report --credentials-stdin` received from `fleet refresh`. They come before the
 * environment and the OS keychain for this run, and child processes never see them.
 */
let forwarded: LockfileCredentials | undefined;

/** Read the Worker URL and token that `fleet refresh` writes to stdin, one per line. */
export function acceptForwardedCredentials(input: string): void {
  const [url = "", token = ""] = input.split(/\r?\n/).map((line) => line.trim());
  if (url === "" || token === "") {
    throw new Error(
      "--credentials-stdin needs the sync Worker URL and API token on standard input, one per line.",
    );
  }
  forwarded = { workerUrl: normalizeWorkerUrl(url), token };
}

const validWorkerUrl = (value: string) =>
  Effect.try({ try: () => normalizeWorkerUrl(value), catch: toError });

export const baseUrl = Effect.gen(function* () {
  const fromEnv = forwarded?.workerUrl ?? envValue("OUTFITTING_SYNC_URL");
  if (fromEnv) {
    return yield* validWorkerUrl(fromEnv);
  }

  if (inAmpOrb()) {
    return yield* new CliFailure({
      message: "OUTFITTING_SYNC_URL is required in a headless environment.",
    });
  }

  const stored = yield* storedSecret(SECRET_SERVICE, URL_SECRET_NAME);

  if (stored) {
    return yield* validWorkerUrl(stored);
  }

  return yield* new CliFailure({
    message:
      "Sync Worker URL is not configured. Run 'outfitting-manager sync configure worker' first.",
  });
});

export async function storeApiToken(token: string): Promise<string> {
  const value = token.trim();
  if (!value) {
    throw new Error("An API token is required.");
  }

  await Bun.secrets.set({
    service: SECRET_SERVICE,
    name: TOKEN_SECRET_NAME,
    value,
  });
  return value;
}

export const promptAndStoreApiToken = promptCredential(
  "Sync API token (stored in your OS keychain)",
  true,
  "An API token is required.",
).pipe(Effect.flatMap((token) => tryPromise(() => storeApiToken(token))));

export const apiToken = Effect.gen(function* () {
  const fromEnv = forwarded?.token ?? envValue("OUTFITTING_SYNC_TOKEN");
  if (fromEnv) {
    return fromEnv;
  }
  if (inAmpOrb()) {
    return yield* new CliFailure({
      message: "OUTFITTING_SYNC_TOKEN is required in a headless environment.",
    });
  }
  // Bun.secrets is experimental and does not isolate credentials between scripts running as the same OS user. That is acceptable for this personal tool, but the keychain entry is not a hard security boundary.
  const stored = yield* storedSecret(SECRET_SERVICE, TOKEN_SECRET_NAME);
  return stored || (yield* promptAndStoreApiToken);
});

const readCredentials = Effect.gen(function* () {
  const workerUrl = yield* baseUrl;
  const token = yield* apiToken;
  return { workerUrl, token } satisfies LockfileCredentials;
});

/** Where a request without explicit credentials gets them. */
export const SyncCredentials = Context.Reference<typeof readCredentials>(
  "outfitting-manager/SyncCredentials",
  { defaultValue: () => readCredentials },
);

/** The Worker URL and token, asking for a token when none is stored. */
export const resolveLockfileCredentials = Effect.flatten(SyncCredentials);

/**
 * Runs a command that reads its credentials at most once, when its first request needs them. Each
 * read can open a Keychain dialog on macOS, and one command can send a request per machine.
 */
export const withCredentialsReadOnce = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Effect.provideServiceEffect(command, SyncCredentials, Effect.cached(readCredentials));

/**
 * The saved Worker URL and token without prompting, or undefined when either is not configured.
 * Automatic status reports use it: they must never stop a command to ask for anything.
 */
export const configuredCredentials = Effect.gen(function* () {
  if (forwarded !== undefined) {
    return forwarded;
  }
  const stored = (name: string) =>
    inAmpOrb() ? Effect.succeed(null) : storedSecret(SECRET_SERVICE, name);
  const workerUrl = envValue("OUTFITTING_SYNC_URL") ?? (yield* stored(URL_SECRET_NAME));
  const token = envValue("OUTFITTING_SYNC_TOKEN") ?? (yield* stored(TOKEN_SECRET_NAME));
  if (!workerUrl || !token) {
    return undefined;
  }
  return { workerUrl: yield* validWorkerUrl(workerUrl), token } satisfies LockfileCredentials;
});

/** The saved credentials, or a failure: a full-screen view cannot stop to ask for them. */
export const savedCredentials = Effect.gen(function* () {
  const credentials = yield* configuredCredentials;
  return (
    credentials ??
    (yield* new CliFailure({
      message:
        "No sync Worker URL or token is stored. Set them with sync configure worker and sync configure token.",
    }))
  );
});
