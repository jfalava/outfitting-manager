import { BunServices } from "@effect/platform-bun";
import { writeOutput } from "@jfalava/ui-effect-cli/output";
import { secret as secretPrompt, text } from "@jfalava/ui-effect-cli/prompt";
import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Context, Effect, Redacted } from "effect";

import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { ui } from "@/ui";

export function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function inAmpOrb(): boolean {
  return envValue("AMP_ORB") === "1";
}

/** Prints that the Keychain keeps a command waiting. A full-screen view must not print it. */
export const KeychainNotice = Context.Reference<(message: string) => Effect.Effect<void>>(
  "outfitting-manager/KeychainNotice",
  { defaultValue: () => (message) => writeOutput(`${ui.warning(message)}\n`, process.stderr) },
);

/**
 * Runs `read`, and says so when the macOS Keychain keeps it waiting. macOS ties an approval to one
 * exact build, so the first read after an upgrade waits for a dialog that can open unnoticed.
 */
export const withKeychainNotice = <A, E, R>(service: string, read: Effect.Effect<A, E, R>) => {
  if (process.platform !== "darwin") {
    return read;
  }
  const notice = Effect.gen(function* () {
    yield* Effect.sleep("1 second");
    const status = yield* ProgramStatus;
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => status.blocked("permission", "Waiting for Keychain approval")),
      () =>
        Effect.flatMap(KeychainNotice, (print) =>
          print(
            `Waiting for the Keychain item ${service}. If macOS shows a dialog, choose Always Allow.`,
          ),
        ).pipe(Effect.andThen(Effect.never)),
      () => Effect.sync(() => status.resume()),
    );
  });
  return Effect.raceFirst(read, notice);
};

/** A value from the OS credential store; null when it is not stored or there is no store. */
export const storedSecret = (service: string, name: string) =>
  withKeychainNotice(
    service,
    tryPromise(async () => {
      try {
        return await Bun.secrets.get({ service, name });
      } catch (error) {
        if (secretsErrorCode(error) === "ERR_SECRETS_PLATFORM_ERROR") {
          return null;
        }
        // Bun reports this only on macOS, when a Keychain dialog was denied.
        if (secretsErrorCode(error) === "ERR_SECRETS_USER_CANCELED") {
          throw new CliFailure({
            message: `Access to the Keychain item ${service} was denied. Try again and choose Always Allow.`,
            cause: error,
          });
        }
        throw error;
      }
    }),
  );

const secretsErrorCode = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? cause.code : undefined;

/** Prompt for a keychain value. Secret input is masked; a blank answer fails with `missing`. */
export function promptCredential(message: string, secret: boolean, missing: string) {
  return Effect.gen(function* () {
    const answer = secret
      ? Redacted.value(yield* secretPrompt(message, { label: "Credential required" }))
      : yield* text(message);
    const value = answer.trim();
    if (value.length === 0) {
      return yield* new CliFailure({ message: missing });
    }
    return value;
  }).pipe(
    Effect.catchTag("PromptUnavailableError", () =>
      Effect.fail(
        new CliFailure({ message: `${missing} Entering it requires an interactive terminal.` }),
      ),
    ),
    Effect.provide(BunServices.layer),
  );
}
