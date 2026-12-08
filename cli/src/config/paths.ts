import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { envValue } from "@/secrets";

/** Unix state root; Windows defaults to Local AppData. */
const DEFAULT_STATE_ROOT_SEGMENTS = [".config", "outfitting"] as const;

export function defaultStateRoot(
  home = homedir(),
  platform = process.platform,
  localAppData = process.env.LOCALAPPDATA,
): string {
  if (platform === "win32") {
    return join(localAppData || join(home, "AppData", "Local"), "outfitting");
  }
  return join(home, ...DEFAULT_STATE_ROOT_SEGMENTS);
}

/** Resolved state root: explicit override or the platform default. */
export function stateRoot(home = homedir(), platform = process.platform): string {
  return envValue("OUTFITTING_STATE_ROOT") ?? defaultStateRoot(home, platform);
}

/**
 * Where this machine keeps what outfitting-manager records about it, such as its fingerprint and
 * last status: `$XDG_STATE_HOME/outfitting`, else `state` under the Windows state root, else
 * `~/.local/state/outfitting`.
 */
export function machineStateDir(home = homedir(), platform = process.platform): string {
  const xdg = envValue("XDG_STATE_HOME");
  if (xdg !== undefined) {
    return join(xdg, "outfitting");
  }
  return platform === "win32"
    ? join(stateRoot(home, platform), "state")
    : join(home, ".local", "state", "outfitting");
}

export function configFilePath(root = stateRoot()): string {
  return join(root, "config.toml");
}

/** The command a user types to run outfitting-manager against `configPath`. */
export function commandPrefix(configPath: string, windows: boolean): string {
  if (resolve(configPath) === resolve(configFilePath(stateRoot()))) {
    return "outfitting-manager";
  }
  if (windows) {
    return `$env:OUTFITTING_CONFIG = '${configPath.replaceAll("'", "''")}'; outfitting-manager`;
  }
  return `outfitting-manager --config '${configPath.replaceAll("'", String.raw`'\''`)}'`;
}

/** Sparse Nix/package/Zsh source tree managed by outfitting-manager. */
export function sparseSourceRoot(root = stateRoot()): string {
  return join(root, "source");
}
