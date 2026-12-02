import { BunServices } from "@effect/platform-bun";
import { secret as secretPrompt, text } from "@jfalava/ui-effect-cli/prompt";
import { Effect, Redacted } from "effect";

import { CliFailure } from "@/errors";

export function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

export function inAmpOrb(): boolean {
  return envValue("AMP_ORB") === "1";
}

export async function storedSecret(service: string, name: string): Promise<string | null> {
  try {
    return await Bun.secrets.get({
      service,
      name,
    });
  } catch (error) {
    if (isUnavailableSecretsStore(error)) {
      return null;
    }
    throw error;
  }
}

function isUnavailableSecretsStore(cause: unknown): boolean {
  if (!(cause instanceof Error) || !("code" in cause)) {
    return false;
  }
  return cause.code === "ERR_SECRETS_PLATFORM_ERROR";
}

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
    // oxlint-disable-next-line effecttsgo/strict-effect-provide -- self-contained prompt run from non-Effect callers; BunServices is stateless.
    Effect.provide(BunServices.layer),
  );
}
