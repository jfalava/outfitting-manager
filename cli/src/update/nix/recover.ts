import { stat } from "node:fs/promises";

import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Console, Effect } from "effect";

import { loadConfig } from "@/config";
import type { ManagerConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { hostPlatform } from "@/platform";
import { promoteToNewestLock } from "@/report/nix";
import { pushLockfile } from "@/sync";
import { ui } from "@/ui";
import { activateHomeManager, activateNixos, activateNixSystem } from "@/update/nix/activate";
import {
  clearNixRecovery,
  defaultNixRecoveryDir,
  hasNixRecovery,
  readNixRecovery,
  setNixRecoveryPhase,
} from "@/update/nix/recovery";
import type { NixRecoveryState } from "@/update/nix/recovery";
import { NIX_LOCK_KIND } from "@/update/nix/types";

export interface RecoverNixOptions {
  config?: ManagerConfig;
  recoveryDir?: string;
  activate?: typeof activateNixSystem;
  activateHomeManager?: typeof activateHomeManager;
  activateNixos?: typeof activateNixos;
  push?: typeof pushLockfile;
}

function activatePreparedNix(
  options: RecoverNixOptions,
  state: NixRecoveryState,
  recoveryDir: string,
) {
  return Effect.gen(function* () {
    const available = yield* Effect.promise(async () =>
      stat(state.systemConfig).then(
        (info) => info.isDirectory(),
        () => false,
      ),
    );
    if (!available) {
      return yield* new CliFailure({
        message: `Pinned Nix build no longer exists: ${state.systemConfig}. Checkpoint retained; refusing to rebuild from a changed source. Run 'outfitting-manager recover nix --clear' to abandon it.`,
      });
    }
    (yield* ProgramStatus).phase("Activating recovered profile");
    if (state.platform === "nixos") {
      const activateNixosFn = options.activateNixos ?? activateNixos;
      const session = yield* ProgramStatus;
      yield* Console.log(ui.heading("Activating the recovered NixOS system…"));
      yield* tryPromise(() =>
        activateNixosFn({
          systemConfig: state.systemConfig,
          alert: session.alert,
          resume: session.resume,
        }),
      );
    } else if (state.platform === "linux") {
      const activateHomeManagerFn = options.activateHomeManager ?? activateHomeManager;
      yield* Console.log(ui.heading("Activating the recovered Home Manager profile…"));
      yield* tryPromise(() =>
        activateHomeManagerFn({
          activationPackage: state.systemConfig,
          repoRoot: state.repoRoot,
        }),
      );
    } else {
      const activate = options.activate ?? activateNixSystem;
      const session = yield* ProgramStatus;
      yield* Console.log(ui.heading("Activating the recovered nix-darwin system…"));
      yield* tryPromise(() =>
        activate({
          systemConfig: state.systemConfig,
          alert: session.alert,
          resume: session.resume,
        }),
      );
    }
    yield* tryPromise(() => setNixRecoveryPhase("activated", recoveryDir));
  });
}

/** Abandon an unfinished checkpoint without activating or publishing it; drops its GC root. */
export const clearNix = (recoveryDir = defaultNixRecoveryDir()) =>
  Effect.gen(function* () {
    const state = yield* tryPromise(() => readNixRecovery(recoveryDir)).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (!(yield* tryPromise(() => hasNixRecovery(recoveryDir)))) {
      return yield* new CliFailure({
        message: `No unfinished Nix recovery checkpoint exists at ${recoveryDir}.`,
      });
    }
    yield* tryPromise(() => clearNixRecovery(recoveryDir));
    yield* Console.log(
      ui.success(
        state?.phase === "activated"
          ? `Cleared the Nix checkpoint at ${recoveryDir}; its activated lock was not published.`
          : `Cleared the Nix checkpoint at ${recoveryDir}; nothing was activated or published.`,
      ),
    );
  });

/** Resume a prepared Nix checkpoint, then publish its lock with compare-and-swap. */
export const recoverNix = (options: RecoverNixOptions = {}) =>
  Effect.gen(function* () {
    const recoveryDir = options.recoveryDir ?? defaultNixRecoveryDir();
    const state = yield* tryPromise(() => readNixRecovery(recoveryDir));
    if (state === undefined) {
      return yield* new CliFailure({
        message: `No unfinished Nix recovery checkpoint exists at ${recoveryDir}.`,
      });
    }

    const config = options.config ?? (yield* tryPromise(() => loadConfig()));
    const platform = hostPlatform();
    if (state.platform !== platform) {
      return yield* new CliFailure({
        message: `Nix recovery checkpoint belongs to ${state.platform}, not ${platform}.`,
      });
    }
    if (state.machine !== config.machineId) {
      return yield* new CliFailure({
        message: `Nix recovery checkpoint belongs to ${state.machine}; current machine is ${config.machineId}.`,
      });
    }
    const push = options.push ?? pushLockfile;

    if (state.phase === "prepared") {
      yield* activatePreparedNix(options, state, recoveryDir);
    }

    (yield* ProgramStatus).phase("Publishing recovered Nix lock");
    yield* Console.log(ui.heading("Publishing the recovered Nix lock…"));
    yield* push({
      machine: config.machineId,
      kind: NIX_LOCK_KIND,
      path: state.lockPath,
      ifMatch: state.baseHash,
    });
    yield* promoteToNewestLock(state.lockPath);
    yield* tryPromise(() => clearNixRecovery(recoveryDir));
    yield* Console.log(ui.success("Nix recovery completed successfully."));
  });
