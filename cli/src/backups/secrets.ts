import { Context, Effect, Layer, Match, Redacted } from "effect";

import { withKeychainNotice } from "@/secrets";

import { BackupError } from "./model.ts";
import type { SecretName, BackupCredentials } from "./model.ts";

export class Secrets extends Context.Service<
  Secrets,
  {
    get(name: SecretName): Effect.Effect<Redacted.Redacted, BackupError>;
    set(name: SecretName, value: Redacted.Redacted): Effect.Effect<void, BackupError>;
  }
>()("backup/Secrets") {
  static layer(
    account: string,
    identities: BackupCredentials,
    platform: NodeJS.Platform = "darwin",
  ) {
    const store = Match.value(platform).pipe(
      Match.when("win32", () => "Credential Manager"),
      Match.when("linux", () => "Secret Service"),
      Match.orElse(() => "Keychain"),
    );
    return Layer.succeed(
      Secrets,
      Secrets.of({
        get: Effect.fn("Secrets.get")(function* (name) {
          const value = yield* withKeychainNotice(
            identities[name],
            Effect.tryPromise({
              try: () => Bun.secrets.get({ service: identities[name], name: account }),
              catch: () =>
                new BackupError({
                  message: `${store} access failed for ${name}. Verify access as the scheduled user.`,
                }),
            }),
          ).pipe(
            Effect.timeout("20 seconds"),
            Effect.mapError(
              () =>
                new BackupError({ message: `${store} access failed or timed out for ${name}.` }),
            ),
          );
          if (value === null || value.length === 0) {
            return yield* new BackupError({
              message: `Missing ${store} credential ${name}. Run backup secrets set ${name}.`,
            });
          }
          return Redacted.make(value);
        }),
        set: Effect.fn("Secrets.set")(function* (name, value) {
          if (Redacted.value(value).length === 0) {
            return yield* new BackupError({ message: "Secret must not be empty." });
          }
          yield* Effect.tryPromise({
            try: () =>
              Bun.secrets.set({
                service: identities[name],
                name: account,
                value: Redacted.value(value),
              }),
            catch: () =>
              new BackupError({ message: `Could not store ${store} credential ${name}.` }),
          });
        }),
      }),
    );
  }
}
