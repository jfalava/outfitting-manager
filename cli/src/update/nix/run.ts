import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Output } from "@jfalava/ui-effect-cli/output";
import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Console, Effect, Match } from "effect";

import { configuredProfile, loadConfig } from "@/config";
import type { ManagerConfig } from "@/config";
import { physicalPath, resolveOutfittingRepo } from "@/config/repo";
import type { NixFlakeRepo, OutfittingRepo } from "@/config/repo";
import { tryPromise } from "@/effect";
import { CliFailure, toCliFailure } from "@/errors";
import type { ManifestFetcher } from "@/fetch/github";
import { hostPlatform } from "@/platform";
import { which } from "@/process";
import { promoteToNewestLock } from "@/report/nix";
import { resolveSetupSource } from "@/setup/run";
import { syncByorSparseSource } from "@/setup/source";
import { validateMacosByorSource } from "@/source/contract";
import { pullLockfile, pushLockfile, resolveLockfileCredentials } from "@/sync";
import { ui } from "@/ui";
import { prepareLinuxSource, resolveLinuxProfile } from "@/update/linux-source";
import { activateHomeManager, activateNixos, activateNixSystem } from "@/update/nix/activate";
import { buildNixSystem, rootNixBuild, verifyOutputLock } from "@/update/nix/build";
import type { NixBuildOptions } from "@/update/nix/build";
import { closeNixLock, openNixLock } from "@/update/nix/lock";
import type { NixLock } from "@/update/nix/lock";
import { describeNixosDrift, nixosDrift } from "@/update/nix/nixos-record";
import {
  clearNixRecovery,
  prepareNixRecovery,
  readNixRecovery,
  setNixRecoveryPhase,
} from "@/update/nix/recovery";
import { ensureNixSymlinks } from "@/update/nix/symlinks";
import { NIX_LOCK_KIND } from "@/update/nix/types";
import type { NixAction } from "@/update/nix/types";
import { updateNixLock } from "@/update/nix/update-lock";

export interface UpdateNixOptions {
  action: NixAction;
  config?: ManagerConfig;
  sourceFetcher?: ManifestFetcher;
  /** Override the platform profile used to pick the flake. */
  profile?: string;
  /** Use the selected local source without fetching remote changes. */
  noRefresh?: boolean;
  /** Skip Linux Nix actions when the selected profile has no Nix declaration. */
  ifConfigured?: boolean;
  /** Skip publishing the related Nix lock after a successful action. */
  noPush?: boolean;
}

type NixSelection =
  | { platform: "macos"; profile: string | undefined }
  | { platform: "linux" | "nixos"; profile: string };

function selectNixProfile(
  config: ManagerConfig,
  override: string | undefined,
): Effect.Effect<NixSelection, CliFailure> {
  const platform = hostPlatform();
  if (platform === "macos") {
    return Effect.succeed({
      platform: "macos",
      profile: configuredProfile(config, "macos", override),
    });
  }
  return Effect.try({
    try: (): NixSelection => {
      const linux = platform === "nixos" ? "nixos" : "linux";
      return { platform: linux, profile: resolveLinuxProfile(config, override, linux) };
    },
    catch: toCliFailure,
  });
}

function resolveMacosRepo(
  options: UpdateNixOptions,
  config: ManagerConfig,
  profile: string | undefined,
) {
  return Effect.gen(function* () {
    const selected = yield* tryPromise(() => resolveSetupSource({ platform: "macos", config }));
    if (selected.repo !== undefined) {
      const repo = yield* tryPromise(() =>
        resolveOutfittingRepo({ config, envRepo: selected.repo, profile, platform: "macos" }),
      );
      yield* tryPromise(() =>
        validateMacosByorSource({ root: repo.root, profile, contract: config.declarations! }),
      );
      return repo;
    }

    (yield* ProgramStatus).phase("Refreshing source");
    yield* Console.log(ui.heading("Refreshing remote source…"));
    const source = yield* tryPromise(() =>
      syncByorSparseSource({
        config,
        platform: "macos",
        profile,
        fetcher: options.sourceFetcher,
        offline: options.noRefresh === true,
      }),
    );
    return yield* tryPromise(() =>
      resolveOutfittingRepo({ config, envRepo: source.root, profile, platform: "macos" }),
    );
  });
}

function resolveActiveRepo(
  options: UpdateNixOptions,
  config: ManagerConfig,
  selection: NixSelection,
): Effect.Effect<OutfittingRepo, CliFailure> {
  if (selection.platform === "macos") {
    return resolveMacosRepo(options, config, selection.profile);
  }
  return tryPromise(() =>
    prepareLinuxSource({
      config,
      platform: selection.platform,
      profile: selection.profile,
      refresh: options.noRefresh !== true,
      fetcher: options.sourceFetcher,
    }),
  ).pipe(Effect.map((source) => source.repo));
}

function nixTargetLabel(repo: NixFlakeRepo): string {
  switch (repo.flakeKind) {
    case "macos":
      return "nix-darwin system";
    case "home-manager":
      return `Home Manager (${repo.homeManagerName})`;
    case "nixos":
      return `NixOS system (${repo.nixosName})`;
    default: {
      const exhaustive: never = repo;
      return exhaustive;
    }
  }
}

async function localFlakeLockPath(repo: NixFlakeRepo): Promise<string | undefined> {
  const lockPath = join(repo.flakePath, "flake.lock");
  try {
    await access(lockPath);
    return lockPath;
  } catch {
    return undefined;
  }
}

function activateNixProfile(repo: NixFlakeRepo, systemConfig: string) {
  return Effect.gen(function* () {
    (yield* ProgramStatus).phase("Activating");
    if (repo.flakeKind === "home-manager") {
      yield* Console.log(ui.heading("Activating Home Manager…"));
      yield* tryPromise(() =>
        activateHomeManager({ activationPackage: systemConfig, repoRoot: repo.root }),
      );
      return;
    }
    const session = yield* ProgramStatus;
    if (repo.flakeKind === "nixos") {
      yield* Console.log(ui.heading(`Activating ${nixTargetLabel(repo)}…`));
      yield* tryPromise(() =>
        activateNixos({
          systemConfig,
          alert: session.alert,
          resume: session.resume,
        }),
      );
      return;
    }
    yield* Console.log(ui.heading("Activating nix-darwin system…"));
    yield* tryPromise(() =>
      activateNixSystem({
        systemConfig,
        alert: session.alert,
        resume: session.resume,
      }),
    );
  });
}

/** Build with the live progress view, which also reports to the terminal title. */
const buildWithProgress = (options: Omit<NixBuildOptions, "session" | "output">) =>
  Effect.gen(function* () {
    const session = yield* ProgramStatus;
    const output = yield* Output;
    return yield* tryPromise(() => buildNixSystem({ ...options, session, output }));
  });

function runNixAction(
  action: Exclude<NixAction, "update">,
  repo: NixFlakeRepo,
  lockPath: string | undefined,
  outputLockPath: string | undefined,
) {
  return Effect.gen(function* () {
    const label = nixTargetLabel(repo);
    switch (action) {
      case "build": {
        (yield* ProgramStatus).phase("Building");
        yield* Console.log(ui.heading(`Building ${label}…`));
        const path = yield* buildWithProgress({ repo, lockPath, outputLockPath, mode: "build" });
        yield* Console.log(ui.success(`Built ${path}`));
        return;
      }
      case "test": {
        (yield* ProgramStatus).phase("Testing build");
        yield* Console.log(ui.heading(`Testing ${label} build…`));
        yield* buildWithProgress({ repo, lockPath, outputLockPath, mode: "test" });
        yield* Console.log(ui.success("Build successful — ready to switch."));
        return;
      }
      case "dry-run": {
        (yield* ProgramStatus).phase("Dry-run build");
        yield* Console.log(ui.heading(`Dry-run ${label} build…`));
        yield* tryPromise(() => buildNixSystem({ repo, lockPath, outputLockPath, mode: "dry" }));
        yield* Console.log(ui.success("Dry-run complete."));
        return;
      }
      case "switch": {
        (yield* ProgramStatus).phase("Building");
        yield* Console.log(ui.heading(`Building ${label}…`));
        const systemConfig = yield* buildWithProgress({
          repo,
          lockPath,
          outputLockPath,
          mode: "build",
        });
        yield* activateNixProfile(repo, systemConfig);
        yield* Console.log(
          ui.success(
            Match.value(repo.flakeKind).pipe(
              Match.when("home-manager", () => "Home Manager switch complete."),
              Match.when("nixos", () => "NixOS switch complete."),
              Match.orElse(() => "nix-darwin switch complete."),
            ),
          ),
        );
        return;
      }
      default: {
        const exhaustive: never = action;
        return exhaustive;
      }
    }
  });
}

function runNixUpdate(
  options: UpdateNixOptions,
  selection: NixSelection,
  repo: NixFlakeRepo,
  lock: NixLock,
) {
  return Effect.gen(function* () {
    const paths = yield* tryPromise(async () => {
      const displayDir = await mkdtemp(join(tmpdir(), "outfitting-nix-update-"));
      try {
        return { displayDir, physicalDir: await physicalPath(displayDir) };
      } catch (error) {
        await rm(displayDir, { force: true, recursive: true });
        throw error;
      }
    });
    const candidateLockPath = join(paths.physicalDir, "updated-flake.lock");
    const buildLockPath = join(paths.physicalDir, "build-flake.lock");

    // Effect.gen does not run `finally` on failure, so cleanup must be a finalizer.
    return yield* Effect.gen(function* () {
      (yield* ProgramStatus).phase("Updating flake inputs");
      yield* Console.log(ui.heading(`Updating flake inputs for ${nixTargetLabel(repo)}…`));
      yield* tryPromise(() =>
        updateNixLock({
          repo,
          referenceLockPath: lock.lockPath,
          outputLockPath: candidateLockPath,
        }),
      );

      (yield* ProgramStatus).phase("Building updated profile");
      yield* Console.log(ui.heading(`Building updated ${nixTargetLabel(repo)}…`));
      const systemConfig = yield* buildWithProgress({
        repo,
        lockPath: candidateLockPath,
        outputLockPath: buildLockPath,
        mode: "build",
      });
      yield* tryPromise(() => verifyOutputLock(candidateLockPath, buildLockPath));

      const credentials = yield* resolveLockfileCredentials;
      const checkpoint = yield* tryPromise(() =>
        prepareNixRecovery({
          lockPath: candidateLockPath,
          baseHash: lock.baseHash,
          platform: selection.platform,
          profile: selection.profile,
          systemConfig,
          repoRoot: repo.root,
        }),
      );

      // The build was --no-link; pin it before activation so a GC cannot strand the checkpoint.
      yield* tryPromise(() => rootNixBuild(systemConfig, join(checkpoint.dir, "system")));
      yield* activateNixProfile(repo, systemConfig);
      yield* tryPromise(() => setNixRecoveryPhase("activated", checkpoint.dir));

      (yield* ProgramStatus).phase("Publishing Nix lock");
      yield* Console.log(ui.heading("Publishing the Nix lock…"));
      yield* pushLockfile({
        // Without a config passed in, the push reads machine_id when it publishes: `sync rename`,
        // or this activation on a machine whose config.toml Home Manager generates, may have
        // changed it since the command started.
        machine: options.config?.machineId,
        kind: NIX_LOCK_KIND,
        path: checkpoint.lockPath,
        ifMatch: lock.baseHash,
        credentials,
      });
      yield* promoteToNewestLock(checkpoint.lockPath, credentials);
      yield* tryPromise(() => clearNixRecovery(checkpoint.dir));
      yield* Console.log(ui.success(`Updated and switched ${nixTargetLabel(repo)}.`));
    }).pipe(
      Effect.ensuring(
        Effect.ignore(tryPromise(() => rm(paths.displayDir, { force: true, recursive: true }))),
      ),
    );
  });
}

function skipUnconfiguredLinuxNix(
  options: UpdateNixOptions,
  config: ManagerConfig,
  selection: NixSelection,
): Effect.Effect<boolean> {
  const declaration =
    selection.platform === "linux"
      ? config.declarations?.profiles[selection.profile]?.linux
      : undefined;
  if (options.ifConfigured !== true || declaration === undefined || declaration.nix !== undefined) {
    return Effect.succeed(false);
  }
  return Console.log(ui.muted(`No Nix flake is declared for ${selection.profile}; skipping.`)).pipe(
    Effect.as(true),
  );
}

function requireNixFlake(
  repo: OutfittingRepo,
  profile: string | undefined,
): Effect.Effect<NixFlakeRepo, CliFailure> {
  if (repo.flakeKind !== "none") {
    return Effect.succeed(repo);
  }
  return Effect.fail(
    new CliFailure({
      message:
        profile === undefined
          ? "The selected BYOR source does not declare a Nix flake."
          : `BYOR profile \`${profile}\` does not declare a Nix flake.`,
    }),
  );
}

/** Build, activate, or update the selected platform's configured Nix flake. */
export const updateNix = (options: UpdateNixOptions) =>
  Effect.gen(function* () {
    const config = options.config ?? (yield* tryPromise(() => loadConfig()));
    if (options.action === "update" && options.noPush === true) {
      return yield* new CliFailure({
        message:
          "nix update must publish its lock after a successful switch; --no-push is not supported.",
      });
    }
    const selection = yield* selectNixProfile(config, options.profile);
    if (yield* skipUnconfiguredLinuxNix(options, config, selection)) {
      return;
    }

    const nixPath = yield* tryPromise(() => which("nix"));
    if (nixPath === undefined) {
      return yield* new CliFailure({ message: "nix is not installed or not in PATH." });
    }

    const recovery = yield* tryPromise(() => readNixRecovery());
    if (recovery !== undefined) {
      return yield* new CliFailure({
        message: `An unfinished Nix recovery checkpoint exists at ${recovery.dir}. Run: outfitting-manager recover nix`,
      });
    }

    if (selection.platform === "nixos") {
      const drift = yield* tryPromise(() => nixosDrift());
      if (drift?.changed === true) {
        yield* Console.log(ui.warning(describeNixosDrift(drift)));
      }
    }

    (yield* ProgramStatus).phase("Preparing source");
    const repo = yield* requireNixFlake(
      yield* resolveActiveRepo(options, config, selection),
      selection.profile,
    );

    yield* tryPromise(() => ensureNixSymlinks(repo));
    yield* runNixActionWithPublish(options, config, selection, repo);
  });

function runNixActionWithPublish(
  options: UpdateNixOptions,
  config: ManagerConfig,
  selection: NixSelection,
  repo: NixFlakeRepo,
) {
  return Effect.gen(function* () {
    (yield* ProgramStatus).phase("Loading Nix lock");
    // openNixLock runs the pull on its own, which would lose this run's output and status.
    const context = yield* Effect.context();
    const pull: typeof pullLockfile = (request) =>
      pullLockfile(request).pipe(Effect.provideContext(context));
    const lock = yield* tryPromise(async () =>
      openNixLock(config, pull, {
        fallbackPath: await localFlakeLockPath(repo),
        allowMissing: true,
        failOnRemoteError: options.action === "update",
      }),
    );
    let resolvedLockDir: string | undefined;
    return yield* Effect.gen(function* () {
      if (lock.warning !== undefined) {
        yield* Console.log(ui.muted(lock.warning));
      }
      if (options.action === "update") {
        yield* runNixUpdate(options, selection, repo, lock);
        return;
      }

      if (options.noPush === true) {
        yield* runNixAction(options.action, repo, lock.lockPath, undefined);
        yield* Console.log(ui.muted("Skipped Nix lock upload (--no-push)."));
        return;
      }

      // Publish the lock Nix resolved, not the one it started from: they differ when
      // flake.nix moved an input's pin since the stored lock was written.
      const displayDir = yield* tryPromise(() =>
        mkdtemp(join(tmpdir(), "outfitting-nix-resolved-")),
      );
      resolvedLockDir = displayDir;
      const resolvedLockPath = join(
        yield* tryPromise(() => physicalPath(displayDir)),
        "flake.lock",
      );
      yield* runNixAction(options.action, repo, lock.lockPath, resolvedLockPath);

      (yield* ProgramStatus).phase("Publishing Nix lock");
      yield* Console.log(ui.heading("Publishing the Nix lock…"));
      yield* pushLockfile({
        machine: options.config?.machineId,
        kind: NIX_LOCK_KIND,
        path: resolvedLockPath,
      });
    }).pipe(
      Effect.ensuring(
        Effect.ignore(
          tryPromise(async () => {
            if (resolvedLockDir !== undefined) {
              await rm(resolvedLockDir, { force: true, recursive: true });
            }
            if (lock.lockDir !== undefined) {
              await closeNixLock(lock.lockDir);
            }
          }),
        ),
      ),
    );
  });
}
