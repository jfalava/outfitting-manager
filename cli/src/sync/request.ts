import { decodeResponse, ErrorBody, FINGERPRINT_HEADER, isJsonValue } from "@outfitting/contract";
import type { Terminal } from "effect";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";

import { toError, tryPromise } from "@/effect";
import { machineFingerprint } from "@/sync/fingerprint";
import { normalizeWorkerUrl, resolveLockfileCredentials } from "@/sync/keychain";
import type { CliRequestInit, LockfileCredentials } from "@/sync/types";

export class WorkerResponseError extends Schema.TaggedError<
  WorkerResponseError,
  { readonly brand: unique symbol }
>()("WorkerResponseError", {
  status: Schema.Finite,
  detail: Schema.String,
  message: Schema.String,
}) {}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

const SEND = { GET: HttpClient.get, PUT: HttpClient.put, DELETE: HttpClient.del } as const;

/** The SHA-256 a Worker ETag names, such as `"ab12…"`, or undefined when it names none. */
export function quotedHash(etag: string | null): string | undefined {
  const match = etag?.match(/^(?:W\/)?"([0-9a-f]{64})"$/i);
  return match?.[1]?.toLowerCase();
}

function endpoint(workerUrl: string, parts: ReadonlyArray<string>): string {
  return `${workerUrl}/${parts.map(encodeURIComponent).join("/")}`;
}

const workerResponseError = Effect.fn("lockfiles.responseError")(function* (
  response: Response,
): Effect.fn.Return<WorkerResponseError, ReturnType<typeof toError>> {
  const contentType = response.headers.get("Content-Type") ?? "";
  let detail = response.statusText;
  if (contentType.includes("application/json")) {
    const raw: unknown = yield* Effect.tryPromise({ try: () => response.json(), catch: toError });
    if (isJsonValue(raw)) {
      const decoded = decodeResponse(ErrorBody, raw, "error");
      if (decoded) {
        detail = decoded.error;
      }
    }
  } else {
    detail = (yield* Effect.tryPromise({ try: () => response.text(), catch: toError })) || detail;
  }

  return new WorkerResponseError({
    status: response.status,
    detail,
    message: `Worker returned ${response.status}: ${detail}`,
  });
});

export const requestEffect = Effect.fn("lockfiles.request")(function* (
  parts: ReadonlyArray<string>,
  init: CliRequestInit = {},
  credentials?: LockfileCredentials,
): Effect.fn.Return<
  Response,
  WorkerResponseError | ReturnType<typeof toError> | Terminal.QuitError
> {
  const resolved = credentials ?? (yield* resolveLockfileCredentials);
  const url = endpoint(normalizeWorkerUrl(resolved.workerUrl), parts);
  // Every write names the machine sending it, so the Worker can refuse a second machine that
  // uses the same ID by mistake.
  const fingerprint: Record<string, string> =
    init.method === undefined
      ? {}
      : { [FINGERPRINT_HEADER]: yield* tryPromise(machineFingerprint) };
  const headers = {
    ...init.headers,
    ...fingerprint,
    Authorization: `Bearer ${resolved.token}`,
  } satisfies Record<string, string>;

  const body =
    init.body === undefined
      ? undefined
      : HttpBody.uint8Array(
          init.body instanceof Uint8Array ? init.body : new Uint8Array(init.body),
          init.headers?.["Content-Type"],
        );
  const httpRequest = SEND[init.method ?? "GET"](url, {
    headers,
    body,
  });
  const response = yield* Effect.gen(function* () {
    const httpResponse = yield* httpRequest;
    const responseBytes = yield* httpResponse.arrayBuffer;
    return yield* Effect.try({
      // The Response constructor refuses any body, even an empty one, for these statuses.
      try: () =>
        new Response(NULL_BODY_STATUSES.has(httpResponse.status) ? null : responseBytes, {
          status: httpResponse.status,
          headers: httpResponse.headers,
        }),
      catch: toError,
    });
  }).pipe(
    Effect.timeout(init.timeoutMs ?? 15_000),
    Effect.mapError(toError),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- also run outside the CLI root (update/nix/lock.ts); FetchHttpClient is stateless.
    Effect.provide(FetchHttpClient.layer),
  );
  if (response.ok) {
    return response;
  }
  const error = yield* workerResponseError(response);
  return yield* error;
});
