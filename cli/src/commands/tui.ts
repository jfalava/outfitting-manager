import { Command } from "effect/cli";

import { fontsScreen } from "@/tui/fonts";

const fontsTuiCommand = Command.make("fonts", {}, () => fontsScreen).pipe(
  Command.withDescription(
    "Browse the private fonts inventory and run the fonts commands from one screen.",
  ),
);

export const tuiCommand = Command.make("tui").pipe(
  Command.withDescription("Interactive terminal screens for the CLI's commands."),
  Command.withSubcommands([fontsTuiCommand]),
);
