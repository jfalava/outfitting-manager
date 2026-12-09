import { confirm } from "@jfalava/ui-effect-cli/prompt";
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { configuredProfile, loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { reportAfterRun } from "@/report/report";
import { restartsAfterRun } from "@/report/restarts";
import { runSetup } from "@/setup/run";
import { ui } from "@/ui";
import { applyBrew, declaredBrewfile } from "@/update/brew";

/** Reconcile packages declared by the selected macOS Brewfile. */
export const macosApplyCommand = Command.make(
  "apply",
  {
    machineId: Flag.String("machine-id").pipe(
      Flag.optional,
      Flag.withDescription("Override machine id (default: auto user:arch-os)."),
    ),
    repo: Flag.String("repo").pipe(
      Flag.optional,
      Flag.withDescription("Local source path override for this invocation."),
    ),
    profile: Flag.String("profile").pipe(
      Flag.optional,
      Flag.withDescription("macOS profile declared in config.toml (defaults to its selection)."),
    ),
    noRefresh: Flag.Boolean("no-refresh").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Use the previously validated source without refreshing it."),
    ),
    strict: Flag.Boolean("strict").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fail when Homebrew Bundle reports an installation error."),
    ),
    prune: Flag.Boolean("prune").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Remove Homebrew packages and taps the Brewfile does not declare (brew bundle cleanup).",
      ),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Prune the displayed packages without prompting."),
    ),
  },
  ({ machineId, repo, profile, noRefresh, strict, prune, yes }) =>
    Effect.gen(function* () {
      const config = yield* tryPromise(() =>
        loadConfig({
          machineId: Option.getOrUndefined(machineId),
        }),
      );
      const selectedProfile = configuredProfile(config, "macos", Option.getOrUndefined(profile));
      const source = yield* runSetup({
        platform: "macos",
        machineId: Option.getOrUndefined(machineId),
        repo: Option.getOrUndefined(repo),
        repoProfile: selectedProfile,
        refreshSource: !noRefresh,
        config,
        skipSymlinks: true,
        nextCommand: "Applying the selected macOS Brewfile…",
      });
      const brewfile = declaredBrewfile(source.root, source.contract, selectedProfile);
      if (brewfile.path === undefined) {
        yield* Console.log(ui.muted("No Brewfile declared; skipping Homebrew apply."));
        return;
      }
      yield* applyBrew({
        config,
        brewfilePath: brewfile.path,
        strict,
        prune,
        yes,
        confirm: process.stdin.isTTY
          ? confirm("Remove these Homebrew packages?").pipe(Effect.orDie)
          : undefined,
      });
    }).pipe(restartsAfterRun(), reportAfterRun(["machine", "brew", "restarts"])),
).pipe(
  Command.withDescription(
    "Reconcile packages declared in the selected macOS Brewfile; use `nix switch` for Nix.",
  ),
);
