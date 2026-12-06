import { stat } from "node:fs/promises";

import type { BackupJobStatus, BackupsSection, MachineSection } from "@outfitting/contract";
import { DateTime, Effect, Result } from "effect";

import { Backup } from "@/backups/backup";
import { backupLive } from "@/backups/live";
import type { JobState } from "@/backups/model";
import { readStatusFacts } from "@/commands/status";
import type { StatusFacts } from "@/commands/status";
import { readTailscaleName } from "@/config/machine-id";
import type { ManagerConfig } from "@/config/types";
import { isNotFound } from "@/errors";
import type { HostPlatform } from "@/platform";
import { runCommand } from "@/process";
import { defaultNixosRecordPath } from "@/update/nix/nixos-record";

/** When outfitting-manager last activated a NixOS system: its activation record's mtime. */
async function lastNixosSwitch(path: string): Promise<number | undefined> {
  try {
    return Math.trunc((await stat(path)).mtimeMs);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The facts a section carries only when they are known. */
function optionalMachineFacts(
  facts: StatusFacts,
  lastSwitch: number | undefined,
  tailscaleName: string | undefined,
): Partial<MachineSection> {
  let optional: Partial<MachineSection> = {};
  if (facts.checkout.branch !== undefined) {
    optional = { ...optional, branch: facts.checkout.branch };
  }
  if (facts.nixos !== undefined) {
    optional = { ...optional, nixos_system: facts.nixos.state };
  }
  if (lastSwitch !== undefined) {
    optional = { ...optional, last_switch_at: lastSwitch };
  }
  if (tailscaleName !== undefined) {
    optional = { ...optional, tailscale_name: tailscaleName };
  }
  return optional;
}

/** The `machine` section: what `status` reports, plus how to reach this machine. */
export async function measureMachine(
  platform: HostPlatform,
  options: {
    config?: ManagerConfig;
    run?: typeof runCommand;
    nixosRecordPath?: string;
    binary?: string;
  } = {},
): Promise<MachineSection> {
  const run = options.run ?? runCommand;
  const [facts, tailscaleName] = await Promise.all([
    readStatusFacts(platform, { config: options.config, run }),
    readTailscaleName(run),
  ]);
  const lastSwitch =
    platform === "nixos"
      ? await lastNixosSwitch(options.nixosRecordPath ?? defaultNixosRecordPath())
      : undefined;
  return {
    platform,
    arch: facts.architecture,
    profile: facts.profile,
    machine_id_configured: facts.config.machineIdOverridden,
    source_mode: facts.source === undefined ? "none" : (facts.config.source?.kind ?? "local"),
    checkout: facts.checkout.state,
    binary: options.binary ?? process.execPath,
    ...optionalMachineFacts(facts, lastSwitch, tailscaleName),
  };
}

const epochMillis = (value: DateTime.Utc) => DateTime.toEpochMillis(value);

function jobStatus(state: JobState): BackupJobStatus {
  let job: BackupJobStatus = {
    job: state.job,
    outcome: state.outcome,
    started_at: epochMillis(state.startedAt),
  };
  if (state.finishedAt !== undefined) {
    job = { ...job, finished_at: epochMillis(state.finishedAt) };
  }
  if (state.acceptedAt !== undefined) {
    job = { ...job, accepted_at: epochMillis(state.acceptedAt) };
  }
  if (state.error !== undefined) {
    job = { ...job, error: state.error };
  }
  return job;
}

const BACKUP_PLATFORMS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
};

/**
 * The `backups` section: each backup profile declared for this platform, with its jobs' local
 * receipts. Reads no credentials and never touches the repository.
 */
export const measureBackups = (config: ManagerConfig, platform = process.platform) =>
  Effect.gen(function* () {
    const backupPlatform = BACKUP_PLATFORMS[platform];
    const names = Object.entries(config.backups?.profiles ?? {})
      .filter(([, declaration]) => declaration.platform === backupPlatform)
      .map(([name]) => name)
      .toSorted();
    const profiles = yield* Effect.forEach(names, (profile) =>
      Effect.gen(function* () {
        const states = yield* Effect.result(
          Effect.gen(function* () {
            return yield* (yield* Backup).status;
          }).pipe(
            // oxlint-disable-next-line effecttsgo/strict-effect-provide -- each profile needs its own settings layer.
            Effect.provide(backupLive(profile)),
          ),
        );
        return Result.isSuccess(states)
          ? { profile, jobs: states.success.map(jobStatus) }
          : { profile, jobs: [], error: states.failure.message };
      }),
    );
    return { profiles } satisfies BackupsSection;
  });
