import { chmod, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { Effect, Result, Schedule, Schema } from "effect";

import { toError } from "@/effect";
import { CliFailure, errorMessage } from "@/errors";
import { ui } from "@/ui";
import { extractZipBinary } from "@/upgrade/archive";
import type { CliRelease, Fetcher } from "@/upgrade/release";
import { signedChecksum } from "@/upgrade/signature";

const DOWNLOAD_TIMEOUT_MS = 60_000;
const DOWNLOAD_ATTEMPTS = 3;

export class DownloadError extends Schema.TaggedError<
  DownloadError,
  { readonly brand: unique symbol }
>()("DownloadError", {
  message: Schema.String,
  retryable: Schema.Boolean,
}) {}

function isRetryableNetworkError(cause: unknown): boolean {
  return cause instanceof Error && /connection|fetch|network|socket|timeout/i.test(cause.message);
}

/** Map a fetch or body-read rejection, treating timeouts and network faults as retryable. */
function downloadFailure(label: string, signal: AbortSignal) {
  return (cause: unknown) =>
    new DownloadError({
      message: signal.aborted
        ? `${label} timed out after ${DOWNLOAD_TIMEOUT_MS}ms.`
        : `${label}: ${errorMessage(cause)}`,
      retryable: signal.aborted || isRetryableNetworkError(cause),
    });
}

const downloadAttemptEffect = Effect.fn("upgrade.downloadAttempt")(function* (
  url: string,
  label: string,
  fetcher: Fetcher,
): Effect.fn.Return<Uint8Array, DownloadError> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = yield* Effect.tryPromise({
    try: () =>
      fetcher(url, {
        headers: { "User-Agent": "outfitting-manager" },
        redirect: "follow",
        signal,
      }),
    catch: downloadFailure(label, signal),
  });
  if (!response.ok) {
    return yield* new DownloadError({
      message: `${label} failed with HTTP ${response.status}: ${url}`,
      retryable: response.status === 408 || response.status === 429 || response.status >= 500,
    });
  }
  return yield* Effect.tryPromise({
    try: async () => new Uint8Array(await response.arrayBuffer()),
    catch: downloadFailure(label, signal),
  });
});

/** Retry retryable failures twice, after 250ms and 500ms. */
export const downloadBytesEffect = (
  url: string,
  label: string,
  fetcher: Fetcher = globalThis.fetch,
): Effect.Effect<Uint8Array, DownloadError> =>
  downloadAttemptEffect(url, label, fetcher).pipe(
    Effect.retry({
      times: DOWNLOAD_ATTEMPTS - 1,
      while: (error) => error.retryable,
      schedule: Schedule.exponential("250 millis"),
    }),
    Effect.withSpan("upgrade.downloadBytes"),
  );

export const installReleaseEffect = Effect.fn("upgrade.installRelease")(function* (
  release: CliRelease,
  targetPath: string,
): Effect.fn.Return<void, DownloadError | CliFailure> {
  // Checked first, so an unsigned or forged release costs no download of the archive.
  const checksums = yield* downloadBytesEffect(release.checksumsUrl, "Release checksums");
  const signature = yield* downloadBytesEffect(release.signatureUrl, "Release signature");
  const expectedChecksum = yield* Effect.try({
    try: () =>
      signedChecksum(checksums, signature, { tag: release.tag, archive: release.assetName }),
    catch: toError,
  });
  const assetBytes = yield* downloadBytesEffect(release.assetUrl, "Release asset");
  const actualChecksum = yield* Effect.try({
    try: () => new Bun.CryptoHasher("sha256").update(assetBytes).digest("hex"),
    catch: toError,
  });
  if (actualChecksum !== expectedChecksum) {
    return yield* new CliFailure({
      message: `Downloaded release asset checksum mismatch (expected ${expectedChecksum}, received ${actualChecksum}).`,
    });
  }

  const bytes = yield* Effect.try({
    try: () => extractZipBinary(assetBytes, release.executableName),
    catch: toError,
  });

  const temporaryPath = `${targetPath}.upgrade-${process.pid}`;
  yield* Effect.tryPromise({
    try: () => writeFile(temporaryPath, bytes, { mode: 0o755 }),
    catch: toError,
  });

  if (process.platform === "win32") {
    return yield* Effect.tryPromise({
      try: () => replaceRunningExecutable(temporaryPath, targetPath),
      catch: toError,
    });
  }

  yield* Effect.tryPromise({ try: () => chmod(temporaryPath, 0o755), catch: toError });
  yield* Effect.tryPromise({ try: () => rename(temporaryPath, targetPath), catch: toError });

  // On macOS, ad-hoc sign the binary so it can access the keychain (Bun.secrets) without being killed (exit 137).
  // Newer Bun versions produce unsigned binaries that are killed on first keychain access, causing silent outfit failures.
  if (process.platform === "darwin") {
    const signing = yield* Effect.result(
      Effect.tryPromise({
        try: async () => {
          const proc = Bun.spawn(["codesign", "--force", "--sign", "-", targetPath], {
            stdout: "ignore",
            stderr: "ignore",
          });
          return proc.exited;
        },
        catch: toError,
      }),
    );
    if (Result.isFailure(signing)) {
      yield* Effect.logWarning(
        ui.warning(
          `Could not codesign ${targetPath}: ${signing.failure.message}. The binary may be killed on keychain access.`,
        ),
      );
    } else if (signing.success !== 0) {
      yield* Effect.logWarning(
        ui.warning(
          `Codesign failed for ${targetPath} (exit ${signing.success}). The binary may be killed on keychain access (exit 137). Run 'codesign --force --sign - ${targetPath}' manually.`,
        ),
      );
    }
  }
});

/**
 * Whether deleting a file failed because a process still runs it (Windows refuses with EPERM),
 * or because another upgrade deleted it first.
 */
const keptOrGone = (cause: unknown) =>
  cause instanceof Error &&
  "code" in cause &&
  ["EBUSY", "EPERM", "EACCES", "ENOENT"].includes(String(cause.code));

/**
 * Put `temporaryPath` at `targetPath` while `targetPath` runs. Windows refuses to overwrite or
 * delete a running executable but lets it be renamed, so the running one moves aside to
 * `<target>.old-<pid>` and the new one takes its place before this process exits. Copies moved
 * aside by earlier upgrades are deleted first, unless a process still runs them.
 */
export async function replaceRunningExecutable(
  temporaryPath: string,
  targetPath: string,
  processId = process.pid,
): Promise<void> {
  const directory = dirname(targetPath);
  const prefix = `${basename(targetPath)}.old-`;
  for (const name of await readdir(directory)) {
    if (name.startsWith(prefix)) {
      // Not rm: on Windows, Bun's rm reports a running file as EFAULT; unlink reports EPERM.
      await unlink(join(directory, name)).catch((error: unknown) =>
        keptOrGone(error) ? undefined : Promise.reject(error),
      );
    }
  }
  const aside = `${targetPath}.old-${processId}`;
  await rename(targetPath, aside);
  try {
    await rename(temporaryPath, targetPath);
  } catch (error) {
    await rename(aside, targetPath);
    throw error;
  }
}
