import { Command } from "effect/cli";

import { makeLinuxApplyCommand } from "@/commands/apply/linux";
import { makeBackupsCommand } from "@/commands/backups";
import { configCommand } from "@/commands/config";
import { makeDebugCommand } from "@/commands/debug";
import { makeLinuxDiffCommand } from "@/commands/diff";
import { fontsCommand } from "@/commands/fonts";
import { makeNixCommand } from "@/commands/nix";
import { provisionCommand } from "@/commands/provision";
import { recoverCommand } from "@/commands/recover";
import { fleetCommand, reportCommand } from "@/commands/report";
import { makeSelfUpdateCommand } from "@/commands/self-update";
import { linuxInitCommand } from "@/commands/setup/linux";
import { sourceCommand } from "@/commands/source";
import { makeStatusCommand } from "@/commands/status";
import { syncCommand } from "@/commands/sync";
import { tuiCommand } from "@/commands/tui";
import { makeLinuxUpdateCommand } from "@/commands/update/linux";
import { validateCommand } from "@/commands/validate";

/** Linux root command surface, including the explicit Ubuntu WSL profile. */
export const makeLinuxRootCommand = (currentVersion: string) =>
  Command.make("outfitting-manager").pipe(
    Command.withDescription(
      "Portable maintenance tools for machines managed by Outfitting Manager. Use --config <path> to select a config.toml file.",
    ),
    Command.withSubcommands([
      linuxInitCommand,
      configCommand,
      makeBackupsCommand(),
      sourceCommand,
      validateCommand,
      makeNixCommand("linux"),
      makeLinuxUpdateCommand(),
      makeLinuxDiffCommand(),
      makeLinuxApplyCommand(),
      recoverCommand,
      syncCommand,
      reportCommand,
      fleetCommand,
      makeStatusCommand("linux"),
      fontsCommand,
      tuiCommand,
      provisionCommand,
      makeSelfUpdateCommand(currentVersion),
      makeDebugCommand("linux"),
    ]),
  );
