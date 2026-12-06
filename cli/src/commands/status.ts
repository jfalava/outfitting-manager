import { stat } from "node:fs/promises";

import { Console, Effect } from "effect";
import { Command } from "effect/cli";

import { autoMachineId, configuredProfile, loadConfig, sparseSourceRoot } from "@/config";
import type { ManagerConfig } from "@/config";
import { tryPromise } from "@/effect";
import { isNotFound, errorMessage } from "@/errors";
import type { HostPlatform } from "@/platform";
import { runCommand } from "@/process";
import { envValue } from "@/secrets";
import { syncByorSparseSource } from "@/setup/source";
import {
  selectByorProfile,
  selectMacosByorProfile,
  selectNixosByorProfile,
  selectWindowsByorProfiles,
} from "@/source/contract";
import type { ByorContract } from "@/source/contract";
import { describeNixosDrift, nixosDrift } from "@/update/nix/nixos-record";
import type { NixosDrift } from "@/update/nix/nixos-record";

async function sourcePathStatus(source: string): Promise<string | undefined> {
  try {
    if (!(await stat(source)).isDirectory()) {
      return "not a directory";
    }
  } catch (error) {
    if (isNotFound(error)) {
      return "missing";
    }
    throw error;
  }
  try {
    await stat(`${source}/.git`);
    return undefined;
  } catch (error) {
    if (isNotFound(error)) {
      return "local source (no Git metadata)";
    }
    throw error;
  }
}

/** A source checkout's state, as the `Source checkout:` and `Git:` lines show it. */
export interface CheckoutStatus {
  state: string;
  branch?: string;
}

async function checkoutStatus(
  source: string | undefined,
  run: typeof runCommand,
  remote = false,
): Promise<CheckoutStatus> {
  if (source === undefined) {
    return { state: "not configured" };
  }
  const pathStatus = await sourcePathStatus(source);
  if (remote && pathStatus === "local source (no Git metadata)") {
    return { state: "cached snapshot (no Git metadata)" };
  }
  if (pathStatus !== undefined) {
    return { state: pathStatus };
  }
  if (remote) {
    return { state: "cached snapshot (unexpected Git metadata)" };
  }
  const result = await run(
    "git",
    ["--no-optional-locks", "-C", source, "status", "--porcelain=v1", "--branch"],
    { inherit: false },
  );
  if (result.code !== 0) {
    return { state: "Git status unavailable" };
  }
  const [branch, ...changes] = result.stdout.trimEnd().split("\n");
  return {
    state: changes.length > 0 ? "dirty" : "clean",
    branch: branch?.replace(/^## /, "") ?? "unknown",
  };
}

function selectedProfile(
  contract: ByorContract,
  platform: HostPlatform,
  config: ManagerConfig,
): string {
  const configured = configuredProfile(config, platform);
  switch (platform) {
    case "linux":
      return selectByorProfile(contract, configured).name;
    case "macos":
      return selectMacosByorProfile(contract, configured).name;
    case "windows":
      return selectWindowsByorProfiles(contract, configured?.split(",")).names.join(",");
    case "nixos":
      return selectNixosByorProfile(contract, configured).name;
  }
}

function readSelectedProfile(platform: HostPlatform, config: ManagerConfig): string {
  try {
    return config.declarations === undefined
      ? "not selected"
      : selectedProfile(config.declarations, platform, config);
  } catch (error) {
    const reason = errorMessage(error);
    return `invalid (${reason})`;
  }
}

function statusSource(config: ManagerConfig, override: string | undefined): string | undefined {
  if (override !== undefined) {
    return override;
  }
  if (config.source?.kind === "local") {
    return config.source.path;
  }
  if (config.source?.kind === "remote") {
    return sparseSourceRoot(config.stateRoot);
  }
  return undefined;
}

export function formatStatusConfiguration(
  platform: HostPlatform,
  config: ManagerConfig,
  observed: { architecture: string; profile: string; inferredMachineId: string },
): string[] {
  const lines = [
    `Platform: ${platform} (${observed.architecture})`,
    `Profile: ${observed.profile}`,
    `Config: ${config.configPath}`,
    `Machine ID: ${config.machineId} (${config.machineIdOverridden ? "configured" : "inferred"})`,
    `Inferred machine ID: ${observed.inferredMachineId}`,
  ];
  if (config.source?.kind === "remote") {
    lines.push(
      "Source mode: remote",
      `Repository: ${config.source.repository}@${config.source.ref}`,
      `Cache: ${sparseSourceRoot(config.stateRoot)}`,
    );
  } else if (config.source?.kind === "local") {
    lines.push("Source mode: local");
  } else {
    lines.push("Source mode: not configured");
  }
  return lines;
}

/** The `Cache validation:` value for a remote source, or undefined for a local one. */
async function cacheFreshness(
  config: ManagerConfig,
  platform: HostPlatform,
  override: string | undefined,
): Promise<string | undefined> {
  if (override !== undefined || config.source?.kind !== "remote") {
    return undefined;
  }
  try {
    await syncByorSparseSource({
      config,
      platform,
      profile: configuredProfile(config, platform),
      offline: true,
    });
    return "current";
  } catch (error) {
    const reason = errorMessage(error);
    return `stale or missing (${reason})`;
  }
}

export type NixosSystemStatus =
  | { state: "managed" | "unrecorded" }
  | { state: "changed"; drift: NixosDrift }
  | { state: "unknown"; reason: string };

async function nixosSystem(drift: typeof nixosDrift): Promise<NixosSystemStatus> {
  try {
    const found = await drift();
    if (found === undefined) {
      return { state: "unrecorded" };
    }
    return found.changed ? { state: "changed", drift: found } : { state: "managed" };
  } catch (error) {
    return { state: "unknown", reason: errorMessage(error) };
  }
}

function nixosSystemLine(status: NixosSystemStatus): string {
  switch (status.state) {
    case "managed":
      return "NixOS system: managed";
    case "unrecorded":
      return "NixOS system: no outfitting-manager activation recorded yet";
    case "changed":
      return describeNixosDrift(status.drift);
    case "unknown":
      return `NixOS system: unknown (${status.reason})`;
  }
}

/** What `status` reports, before formatting. `report` builds the machine section from it. */
export interface StatusFacts {
  platform: HostPlatform;
  config: ManagerConfig;
  architecture: string;
  profile: string;
  inferredMachineId: string;
  /** Remote sources only. */
  cache: string | undefined;
  source: string | undefined;
  checkout: CheckoutStatus;
  /** NixOS only. */
  nixos: NixosSystemStatus | undefined;
}

/** Inspect paths and Git without initializing state, fetching, or reading credentials. */
export async function readStatusFacts(
  platform: HostPlatform,
  options: {
    config?: ManagerConfig;
    run?: typeof runCommand;
    envRepo?: string;
    drift?: typeof nixosDrift;
  } = {},
): Promise<StatusFacts> {
  const config = options.config ?? (await loadConfig());
  const override = options.envRepo ?? envValue("OUTFITTING_REPO");
  const source = statusSource(config, override);
  return {
    platform,
    config,
    architecture: process.arch,
    profile: readSelectedProfile(platform, config),
    inferredMachineId: autoMachineId(),
    cache: await cacheFreshness(config, platform, override),
    source,
    checkout: await checkoutStatus(
      source,
      options.run ?? runCommand,
      override === undefined && config.source?.kind === "remote",
    ),
    nixos: platform === "nixos" ? await nixosSystem(options.drift ?? nixosDrift) : undefined,
  };
}

export function formatStatus(facts: StatusFacts): string {
  const { checkout } = facts;
  return [
    ...formatStatusConfiguration(facts.platform, facts.config, facts),
    ...(facts.cache === undefined ? [] : [`Cache validation: ${facts.cache}`]),
    ...(facts.source === undefined ? [] : [`Source: ${facts.source}`]),
    `Source checkout: ${checkout.state}`,
    ...(checkout.branch === undefined ? [] : [`Git: ${checkout.branch}`]),
    ...(facts.nixos === undefined ? [] : [nixosSystemLine(facts.nixos)]),
  ].join("\n");
}

export async function readStatus(
  platform: HostPlatform,
  options: Parameters<typeof readStatusFacts>[1] = {},
): Promise<string> {
  return formatStatus(await readStatusFacts(platform, options));
}

export const makeStatusCommand = (platform: HostPlatform) =>
  Command.make("status", {}, () =>
    tryPromise(() => readStatus(platform)).pipe(Effect.flatMap(Console.log)),
  ).pipe(
    Command.withDescription("Inspect platform, profile, paths, machine ID, and source state."),
  );
