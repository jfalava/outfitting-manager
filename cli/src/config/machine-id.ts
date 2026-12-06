import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";

import { runCommand } from "@/process";
import { envValue } from "@/secrets";

const PLATFORM_NAMES = new Map([
  ["darwin", "darwin"],
  ["win32", "windows"],
  ["linux", "linux"],
]);

const CPU_NAMES = new Map([
  ["arm64", "aarch64"],
  ["aarch64", "aarch64"],
  ["x64", "x86_64"],
  ["x86_64", "x86_64"],
  ["ia32", "i686"],
  ["x86", "i686"],
]);

/**
 * Nix-style system triple fragment used in machine ids today
 * (e.g. `jfalava:aarch64-darwin`).
 */
export function hostSystemTriple(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === "darwin" && arch !== "arm64" && arch !== "aarch64") {
    throw new Error("macOS requires Apple Silicon.");
  }

  const os = PLATFORM_NAMES.get(platform) ?? platform;
  const cpu = CPU_NAMES.get(arch) ?? arch;

  return `${cpu}-${os}`;
}

function defaultUsername(): string {
  const fromEnv = envValue("USER") ?? envValue("USERNAME");
  if (fromEnv) {
    return fromEnv;
  }
  try {
    return userInfo().username;
  } catch {
    return "user";
  }
}

/** Auto machine id: `user:arch-os` (e.g. `jfalava:aarch64-darwin`). */
export function autoMachineId(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  username = defaultUsername(),
): string {
  return `${username}:${hostSystemTriple(platform, arch)}`;
}

/**
 * Machine IDs a person picks: letters, digits, `.`, `_`, `-` and `:` (the automatic IDs use
 * `:`), starting with a letter or digit. They name lockfile keys and URL path segments.
 */
export const MACHINE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** The first label of `Self.DNSName` in `tailscale status --json`, such as `jfa-mac-mini`. */
export function tailscaleMachineName(statusJson: string): string | undefined {
  let status: unknown;
  try {
    status = JSON.parse(statusJson);
  } catch {
    return undefined;
  }
  if (typeof status !== "object" || status === null || !("Self" in status)) {
    return undefined;
  }
  const self: unknown = status.Self;
  if (typeof self !== "object" || self === null || !("DNSName" in self)) {
    return undefined;
  }
  const dnsName: unknown = self.DNSName;
  if (typeof dnsName !== "string") {
    return undefined;
  }
  const label = dnsName.split(".")[0]?.toLowerCase();
  return label !== undefined && MACHINE_ID_PATTERN.test(label) ? label : undefined;
}

/** `username-hostname-arch`, such as `jfalava-jfa-mac-mini-aarch64`. */
export function hostMachineId(
  hostname: string,
  username: string,
  arch: string = process.arch,
): string | undefined {
  const parts = [username, hostname.trim(), CPU_NAMES.get(arch) ?? arch].map((part) =>
    part
      .replaceAll(/[^A-Za-z0-9._-]+/g, "-")
      .replaceAll(/^-+|-+$/g, "")
      .toLowerCase(),
  );
  if (parts.some((part) => part.length === 0)) {
    return undefined;
  }
  const id = parts.join("-");
  return MACHINE_ID_PATTERN.test(id) ? id : undefined;
}

async function tailscaleStatus(run: typeof runCommand): Promise<string | undefined> {
  try {
    const result = await run("tailscale", ["status", "--json"], { inherit: false });
    return result.code === 0 ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** This machine's Tailscale name, or undefined when Tailscale is missing or not running. */
export async function readTailscaleName(
  run: typeof runCommand = runCommand,
): Promise<string | undefined> {
  const status = await tailscaleStatus(run);
  return status === undefined ? undefined : tailscaleMachineName(status);
}

/**
 * The OS's own name for the machine, which unlike `os.hostname()` does not follow the network:
 * macOS's LocalHostName, Linux's /etc/hostname.
 */
async function fixedHostname(
  run: typeof runCommand,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  try {
    if (platform === "darwin") {
      const result = await run("scutil", ["--get", "LocalHostName"], { inherit: false });
      return result.code === 0 ? result.stdout.trim() || undefined : undefined;
    }
    if (platform === "linux") {
      return (await readFile("/etc/hostname", "utf8")).split("\n")[0]?.trim() || undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Machine IDs to offer, best first: the Tailscale machine name, then `username-hostname-arch`.
 * Empty when neither is available, such as on a machine without Tailscale on Windows.
 */
export async function suggestMachineIds(
  run: typeof runCommand = runCommand,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const [tailscaleName, hostname] = await Promise.all([
    readTailscaleName(run),
    fixedHostname(run, platform),
  ]);
  const suggestions = [
    tailscaleName,
    hostname === undefined ? undefined : hostMachineId(hostname, defaultUsername()),
  ];
  return [...new Set(suggestions.filter((id) => id !== undefined))];
}
