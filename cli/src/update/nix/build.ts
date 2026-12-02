import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

import type { TerminalOutput } from "@jfalava/ui-effect-cli/output";

import type { NixFlakeRepo } from "@/config/repo";
import { runCommand } from "@/process";
import type { RunCommandResult } from "@/process";
import { createNixBuildProgress } from "@/update/nix/progress";
import type { NixBuildSession } from "@/update/nix/progress";
import { nixEnv } from "@/update/nix/types";

export type NixBuildMode = "build" | "test" | "dry";

export interface NixBuildOptions {
  repo: NixFlakeRepo;
  /** Remote lock path when available. */
  lockPath?: string;
  /** Write Nix's evaluated lock to this path instead of the source flake. */
  outputLockPath?: string;
  mode: NixBuildMode;
  /** Receives the build's phase and progress for the terminal title. */
  session?: NixBuildSession;
  /** Where build progress renders (default stderr). */
  stream?: NodeJS.WriteStream;
  /** The invocation's terminal output, shared with other live regions. */
  output?: TerminalOutput;
  run?: typeof runCommand;
}

/**
 * Home Manager and nix-darwin flakes reach repository files through OUTFITTING_REPO, so
 * their own directory is enough. NixOS system flakes usually import siblings by relative
 * path (they must also build purely, e.g. for images), so they are addressed inside the
 * source root: a git checkout contributes only tracked files, like nixos-rebuild; a sparse
 * source holds only the declared paths.
 */
export function flakeRef(
  repo: NixFlakeRepo,
  exists: (path: string) => boolean = existsSync,
): string {
  if (repo.flakeKind !== "nixos") {
    return `path:${repo.flakePath}#${repo.systemAttr}`;
  }
  const dir = relative(repo.root, repo.flakePath);
  const scheme = exists(join(repo.root, ".git")) ? "git+file" : "path";
  const query = dir === "" ? "" : `?dir=${encodeURIComponent(dir).replaceAll("%2F", "/")}`;
  return `${scheme}:${repo.root}${query}#${repo.systemAttr}`;
}

function baseArgs(
  mode: NixBuildMode,
  lockPath: string | undefined,
  outputLockPath: string | undefined,
): string[] {
  const args = ["build", "--impure", "--no-link"];
  if (mode === "build" || mode === "test") {
    // Progress events on stderr; the CLI draws them instead of Nix's own bar.
    args.push("--print-out-paths", "--log-format", "internal-json");
  }
  if (mode === "dry") {
    args.push("--dry-run", "--no-write-lock-file");
  }
  if (lockPath !== undefined) {
    args.push("--reference-lock-file", lockPath);
  }
  if (outputLockPath !== undefined) {
    args.push("--output-lock-file", outputLockPath);
  } else if (lockPath !== undefined && mode !== "dry") {
    args.push("--no-write-lock-file");
  }
  return args;
}

async function verifyOutputLock(options: NixBuildOptions): Promise<void> {
  if (options.outputLockPath === undefined || options.lockPath === undefined) {
    return;
  }

  let referenceLock: Buffer;
  let buildLock: Buffer;
  try {
    [referenceLock, buildLock] = await Promise.all([
      readFile(options.lockPath),
      readFile(options.outputLockPath),
    ]);
  } catch (error) {
    throw new Error("Nix build succeeded but did not produce its evaluated flake.lock.", {
      cause: error,
    });
  }
  if (!referenceLock.equals(buildLock)) {
    throw new Error(
      "Nix resolved a different flake.lock while building; refusing to activate or publish the update.",
    );
  }
}

/**
 * Build (or dry-run) the active flake derivation (nix-darwin system or HM activationPackage).
 * Returns the store path when mode is build|test; empty for dry.
 */
export async function buildNixSystem(options: NixBuildOptions): Promise<string> {
  const run = options.run ?? runCommand;
  const args = [
    ...baseArgs(options.mode, options.lockPath, options.outputLockPath),
    flakeRef(options.repo),
  ];

  if (options.mode === "dry") {
    const result: RunCommandResult = await run("nix", args, {
      inherit: true,
      env: nixEnv(options.repo.root),
    });
    if (result.code !== 0) {
      throw new Error(`nix build failed (exit ${result.code}).`);
    }
    return "";
  }

  const progress = createNixBuildProgress({
    session: options.session,
    stream: options.stream,
    output: options.output,
  });
  let result: RunCommandResult | undefined;
  try {
    result = await run("nix", args, {
      inherit: false,
      env: nixEnv(options.repo.root),
      onStderrLine: progress.feed,
    });
  } finally {
    progress.finish(result?.code === 0);
  }

  if (result.code !== 0) {
    const detail = progress.failureDetail() || result.stdout.trim();
    throw new Error(`nix build failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
  }

  await verifyOutputLock(options);

  const outPath = result.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .at(-1);

  if (outPath === undefined) {
    throw new Error("nix build succeeded but printed no output path.");
  }
  return outPath;
}

/**
 * Register `link` as an indirect GC root for a built store path, so garbage collection
 * cannot delete a checkpointed build before it is activated. Removing `link` drops the root.
 */
export async function rootNixBuild(
  storePath: string,
  link: string,
  run: typeof runCommand = runCommand,
): Promise<void> {
  const result = await run("nix-store", ["--realise", storePath, "--add-root", link], {
    inherit: false,
  });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(
      `Could not register a GC root for ${storePath} (exit ${result.code})${detail ? `: ${detail}` : ""}`,
    );
  }
}
