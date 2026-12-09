import { Command } from "effect/cli";

import { macosApplyCommand } from "@/commands/apply/macos";
import { makeBackupsCommand } from "@/commands/backups";
import { configCommand } from "@/commands/config";
import { makeDebugCommand } from "@/commands/debug";
import { makeMacosDiffCommand } from "@/commands/diff";
import { fontsCommand } from "@/commands/fonts";
import { homebrewCommand } from "@/commands/homebrew";
import { makeNixCommand } from "@/commands/nix";
import { provisionCommand } from "@/commands/provision";
import { recoverCommand } from "@/commands/recover";
import { fleetCommand, reportCommand } from "@/commands/report";
import { makeSelfUpdateCommand } from "@/commands/self-update";
import { macosInitCommand } from "@/commands/setup/macos";
import { sourceCommand } from "@/commands/source";
import { makeStatusCommand } from "@/commands/status";
import { syncCommand } from "@/commands/sync";
import { tuiCommand } from "@/commands/tui";
import { makeMacosUpdateCommand } from "@/commands/update";
import { validateCommand } from "@/commands/validate";

/**
 * macOS root command surface.
 * The Windows entrypoint registers its own platform-specific command tree.
 */
export const makeMacosRootCommand = (currentVersion: string) =>
  Command.make("outfitting-manager").pipe(
    Command.withDescription(
      "Portable maintenance tools for machines managed by Outfitting Manager. Use --config <path> to select a config.toml file.",
    ),
    Command.withSubcommands([
      macosInitCommand,
      macosApplyCommand,
      configCommand,
      makeBackupsCommand(),
      sourceCommand,
      validateCommand,
      makeNixCommand("macos"),
      makeMacosUpdateCommand(),
      makeMacosDiffCommand(),
      homebrewCommand,
      recoverCommand,
      syncCommand,
      reportCommand,
      fleetCommand,
      makeStatusCommand("macos"),
      fontsCommand,
      tuiCommand,
      provisionCommand,
      makeSelfUpdateCommand(currentVersion),
      makeDebugCommand("macos"),
    ]),
  );
