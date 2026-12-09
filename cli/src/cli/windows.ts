import { Command } from "effect/cli";

import { makeBackupsCommand } from "@/commands/backups";
import { configCommand } from "@/commands/config";
import { makeDebugCommand } from "@/commands/debug";
import { makeWindowsDiffCommand } from "@/commands/diff";
import { fontsCommand } from "@/commands/fonts";
import { provisionCommand } from "@/commands/provision";
import { fleetCommand, reportCommand } from "@/commands/report";
import { makeSelfUpdateCommand } from "@/commands/self-update";
import { windowsInitCommand } from "@/commands/setup/windows";
import { sourceCommand } from "@/commands/source";
import { makeStatusCommand } from "@/commands/status";
import { syncCommand } from "@/commands/sync";
import { tuiCommand } from "@/commands/tui";
import { makeWindowsUpdateCommand } from "@/commands/update/windows";
import { validateCommand } from "@/commands/validate";
import { windowsApplyCommand } from "@/commands/windows-apply";
import { windowsPackageCommands } from "@/commands/windows-packages";

/** Windows root command surface. */
export const makeWindowsRootCommand = (currentVersion: string) =>
  Command.make("outfitting-manager").pipe(
    Command.withDescription(
      "Portable maintenance tools for machines managed by Outfitting Manager. Use --config <path> to select a config.toml file.",
    ),
    Command.withSubcommands([
      windowsInitCommand,
      configCommand,
      makeBackupsCommand(),
      sourceCommand,
      validateCommand,
      makeWindowsUpdateCommand(),
      makeWindowsDiffCommand(),
      windowsApplyCommand,
      ...windowsPackageCommands,
      syncCommand,
      reportCommand,
      fleetCommand,
      makeStatusCommand("windows"),
      fontsCommand,
      tuiCommand,
      provisionCommand,
      makeSelfUpdateCommand(currentVersion),
      makeDebugCommand("windows"),
    ]),
  );
