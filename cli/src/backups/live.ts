import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { Backup } from "@/backups/backup";
import { Processes } from "@/backups/process";
import { Secrets } from "@/backups/secrets";
import { Settings } from "@/backups/settings";

/** The services a backup command runs with, for one backup profile (or the configured one). */
export const backupLive = (profile: string | undefined) => {
  const settings = Settings.layer(profile).pipe(Layer.provide(BunServices.layer));
  const keychain = Layer.unwrap(
    Effect.gen(function* () {
      const config = yield* Settings;
      return Secrets.layer(config.account, config.credentials, process.platform);
    }),
  ).pipe(Layer.provide(settings));
  const dependencies = Layer.mergeAll(
    settings,
    keychain,
    Processes.layer,
    FetchHttpClient.layer,
  ).pipe(Layer.provide(BunServices.layer));
  return Backup.layer.pipe(Layer.provideMerge(dependencies), Layer.provide(BunServices.layer));
};
