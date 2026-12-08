import { lstat, readFile } from "node:fs/promises";

import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { loadConfig } from "@/config/load";
import type { BackupsConfig, FleetConfig, FontsConfig, ManagerConfig } from "@/config/types";
import { publishValidatedConfig } from "@/config/write";
import { classifyGitHubRepository, readGitHubFile } from "@/fetch/github";
import type { ManifestFetcher } from "@/fetch/github";
import type { runCommand } from "@/process";
import { readGitFile } from "@/setup/source";
import {
  parseByorContractJson,
  readByorContractFile,
  windowsSharedArtifacts,
} from "@/source/contract";
import type {
  BackupPlatform,
  ByorBackupsDeclaration,
  ByorContract,
  ByorWindowsShared,
} from "@/source/contract";

/** Where a manifest lives: a directory on this machine, or a Git repository at a ref. */
export type ManifestLocation = { root: string } | { repository: string; ref: string };

interface ManifestReadOptions {
  run?: typeof runCommand;
  fetcher?: ManifestFetcher;
}

/** Read and validate a source-relative outfitting.json. */
export async function readSourceManifest(
  location: ManifestLocation,
  path: string,
  options: ManifestReadOptions = {},
): Promise<ByorContract> {
  if ("root" in location) {
    return readByorContractFile(location.root, path);
  }
  const repository = classifyGitHubRepository(location.repository);
  if (repository !== undefined) {
    const file = await readGitHubFile({ ...options, repository, ref: location.ref, path });
    return parseByorContractJson(new TextDecoder().decode(file.body), path);
  }
  return parseByorContractJson(
    await readGitFile({
      run: options.run,
      repository: location.repository,
      ref: location.ref,
      path,
    }),
    path,
  );
}

/**
 * Backups after importing a manifest: this platform's backup profiles and credentials come from
 * the manifest, other platforms' profiles and machine-local settings stay.
 */
export function importedBackups(
  manifest: ByorContract | undefined,
  existing: BackupsConfig | undefined,
  platform: BackupPlatform,
): BackupsConfig | undefined {
  if (manifest === undefined) {
    return existing;
  }
  const declaration: ByorBackupsDeclaration = manifest.backups ?? {
    defaultProfile: "",
    profiles: {},
  };
  const profiles = Object.fromEntries(
    Object.entries(existing?.profiles ?? {}).filter(([, profile]) => profile.platform !== platform),
  );
  const imported = Object.entries(declaration.profiles).filter(
    ([, entry]) => entry.platform === platform,
  );
  for (const [name, profile] of imported) {
    if (profiles[name] !== undefined) {
      throw new Error(`Backup profile ${name} conflicts with an unrelated platform.`);
    }
    profiles[name] = profile;
  }
  const preferred = declaration.defaultProfile;
  const profile = Object.hasOwn(profiles, preferred) ? preferred : Object.keys(profiles)[0];
  if (profile === undefined) {
    return undefined;
  }
  const config: BackupsConfig = { ...existing, profile, profiles };
  if (imported.length > 0 && declaration.credentials !== undefined) {
    config.credentials = declaration.credentials;
  }
  return config;
}

/** config.toml as parsed TOML, with the sections its schema allows. */
interface ConfigDocument {
  schema?: 2;
  machine_id?: string;
  source?: { path?: string; repository?: string; ref?: string; manifest?: string };
  linux?: { profile?: string };
  macos?: { profile?: string };
  nixos?: { profile?: string };
  windows?: { profiles?: string[]; shared?: Omit<ByorWindowsShared, "defaultProfiles"> };
  fonts?: FontsConfig;
  fleet?: FleetConfig;
  backups?: BackupsConfig;
  profiles?: ByorContract["profiles"];
}

/**
 * Replace a config document's declarations with the manifest's: profiles, Windows shared
 * paths, and this platform's backup profiles. Everything machine-local stays.
 */
function withManifestDeclarations(
  document: ConfigDocument,
  manifest: ByorContract,
  platform: BackupPlatform,
): ConfigDocument {
  // Assigning over the spread keeps each section where it was, so a config that already
  // matches serializes identically and is not rewritten.
  const next: ConfigDocument = { ...document, profiles: manifest.profiles };
  const { shared: _shared, ...windowsLocal } = document.windows ?? {};
  const shared = windowsSharedArtifacts(manifest.windows);
  const nextWindows = shared === undefined ? windowsLocal : { ...windowsLocal, shared };
  if (Object.keys(nextWindows).length > 0) {
    next.windows = nextWindows;
  } else {
    delete next.windows;
  }
  const backups = importedBackups(manifest, document.backups, platform);
  if (backups !== undefined) {
    next.backups = backups;
  } else {
    delete next.backups;
  }
  return next;
}

export interface ManifestImport {
  config: ManagerConfig;
  /** Source-relative manifest path, when config.toml changed. */
  updatedFrom?: string;
}

/**
 * Copy the declarations of `[source] manifest` into config.toml, so the repository stays their
 * only owner. Writes only when they changed, and leaves config.toml alone without a manifest.
 */
export async function importConfiguredManifest(
  config: ManagerConfig,
  platform: BackupPlatform,
  options: ManifestReadOptions = {},
): Promise<ManifestImport> {
  const source = config.source;
  if (source?.manifest === undefined) {
    return { config };
  }
  const location = source.kind === "local" ? { root: source.path } : source;
  const manifest = await readSourceManifest(location, source.manifest, options);
  const contents = await readFile(config.configPath, "utf8");
  // SAFETY: loadConfig has already validated this file against the config schema.
  const current = parseToml(contents) as ConfigDocument;
  const serialized = `${stringifyToml(withManifestDeclarations(current, manifest, platform)).trimEnd()}\n`;
  if (serialized === `${stringifyToml(current).trimEnd()}\n`) {
    return { config };
  }
  if ((await lstat(config.configPath)).isSymbolicLink()) {
    throw new Error(
      `${config.configPath} is a symlink, so its declarations cannot follow ${source.manifest}. Update the file it links to, or remove [source].manifest.`,
    );
  }
  await publishValidatedConfig(config.stateRoot, config.configPath, serialized, {
    expectedExistingContents: contents,
  });
  const reloaded = await loadConfig({ stateRoot: config.stateRoot, configPath: config.configPath });
  // Keep this invocation's machine ID, which may come from a flag or the environment.
  return {
    config: {
      ...reloaded,
      machineId: config.machineId,
      machineIdOverridden: config.machineIdOverridden,
    },
    updatedFrom: source.manifest,
  };
}
