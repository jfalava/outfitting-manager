import { isNixosHost } from "@/platform/nixos";

export interface ReleaseAsset {
  archive: string;
  executable: string;
}

const ASSETS = new Map<string, ReleaseAsset>([
  [
    "darwin:arm64",
    { archive: "outfitting-manager-darwin-arm64.zip", executable: "outfitting-manager" },
  ],
  [
    "linux:arm64",
    { archive: "outfitting-manager-linux-arm64.zip", executable: "outfitting-manager" },
  ],
  ["linux:x64", { archive: "outfitting-manager-linux-x64.zip", executable: "outfitting-manager" }],
  [
    "nixos:arm64",
    { archive: "outfitting-manager-nixos-arm64.zip", executable: "outfitting-manager" },
  ],
  ["nixos:x64", { archive: "outfitting-manager-nixos-x64.zip", executable: "outfitting-manager" }],
  [
    "win32:x64",
    { archive: "outfitting-manager-windows-x64.zip", executable: "outfitting-manager.exe" },
  ],
]);

const normalizePath = (path: string): string => path.replaceAll("\\", "/").toLowerCase();

const isCompiledBinaryPath = (normalizedPath: string): boolean =>
  normalizedPath.startsWith("/$bunfs/") || /^[a-z]:\/~bun\/root\//.test(normalizedPath);

/**
 * The release asset for this host. NixOS is detected from the running OS, not the binary,
 * so a Linux build on NixOS (or the reverse) replaces itself with the matching build.
 */
export function releaseAssetFor(
  platform = process.platform,
  arch = process.arch,
  nixos = isNixosHost(),
): ReleaseAsset {
  const asset = ASSETS.get(`${platform === "linux" && nixos ? "nixos" : platform}:${arch}`);
  if (asset === undefined) {
    throw new Error(`Self-update is not supported on ${platform}/${arch}.`);
  }
  return asset;
}

/** The command that runs this CLI again: the compiled binary, or Bun with the entry script. */
export function selfInvocation(main = Bun.main, execPath = process.execPath): string[] {
  return isCompiledBinaryPath(normalizePath(main)) ? [execPath] : [execPath, main];
}

export function executablePath(main = Bun.main, execPath = process.execPath): string {
  const normalizedMain = normalizePath(main);
  const isCompiledBinary = isCompiledBinaryPath(normalizedMain);
  if (!isCompiledBinary && normalizedMain !== normalizePath(execPath)) {
    throw new Error(
      "self-update must be run from the compiled outfitting-manager binary, not from Bun source.",
    );
  }
  return execPath;
}
