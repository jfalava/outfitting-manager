import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import { Effect, Option } from "effect";
import { Argument, Command } from "effect/cli";

import { KeychainNotice } from "@/secrets";
import { commandsScreen } from "@/tui/commands";
import { fontsScreen } from "@/tui/fonts";

const DESCRIPTION = "Browse and run every command from one full-screen list.";

/** A printed line would land in the middle of the screen; the program status still reports the wait. */
const withoutKeychainNotice = Effect.provideService(KeychainNotice, () => Effect.void);

/**
 * Ends the process once the screen has closed. What the screen was still reading may be a call that
 * nothing can stop, such as one waiting for Keychain approval, and would keep the process alive.
 * Only a screen may end this way: it writes to a terminal, while an exit cuts piped output short.
 */
const thenExit = Effect.andThen(
  Effect.flatMap(ProgramStatus, (status) =>
    Effect.sync(() => {
      status.close();
      process.exit();
    }),
  ),
);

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
  ({ screen }) =>
    Effect.suspend(() => (Option.isSome(screen) ? fontsScreen : commandsScreen)).pipe(
      withoutKeychainNotice,
      thenExit,
    ),
).pipe(Command.withDescription(DESCRIPTION));

/** The NixOS system flake owns fonts, so NixOS has no fonts screen. */
export const nixosTuiCommand = Command.make("tui", {}, () =>
  commandsScreen.pipe(withoutKeychainNotice, thenExit),
).pipe(Command.withDescription(DESCRIPTION));
