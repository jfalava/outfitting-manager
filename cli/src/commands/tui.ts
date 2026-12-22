import { Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";

import { commandsScreen } from "@/tui/commands";
import { fontsScreen } from "@/tui/fonts";

const DESCRIPTION = "Browse and run every command from one full-screen list.";

/** An argument and not a subcommand, because commands with subcommands run nothing themselves. */
export const tuiCommand = Command.make(
  "tui",
  {
    screen: Argument.Literals("screen", ["fonts"]).pipe(
      Argument.withDescription(
        "Open this screen instead: fonts browses the private fonts inventory and runs the fonts commands.",
      ),
      Argument.optional,
    ),
  },
  ({ screen }) => Effect.suspend(() => (Option.isSome(screen) ? fontsScreen : commandsScreen)),
).pipe(Command.withDescription(DESCRIPTION));

/** The NixOS system flake owns fonts, so NixOS has no fonts screen. */
export const nixosTuiCommand = Command.make("tui", {}, () => commandsScreen).pipe(
  Command.withDescription(DESCRIPTION),
);
