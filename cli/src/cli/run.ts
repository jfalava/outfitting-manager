import { BunServices } from "@effect/platform-bun";
import { commandHelpLayer } from "@jfalava/ui-effect-cli/help";
import { Output, TerminalOutput } from "@jfalava/ui-effect-cli/output";
import { ProgramStatus, withProgramStatus } from "@jfalava/ui-effect-cli/status";
import type { StatusOutput } from "@jfalava/ui-effect-cli/status";
import { Style } from "@jfalava/ui-effect-cli/style";
import { Cause, Effect, Predicate, Terminal } from "effect";
import { CliError, Command } from "effect/cli";

import { normalizeCommandAlias } from "@/arguments";
import { CliFailure, errorMessage } from "@/errors";
import { withCredentialsReadOnce } from "@/sync/keychain";
import { RootCommand } from "@/tui/command-tree";
import { ui } from "@/ui";

/** This CLI uses branches as namespaces and leaves as executable commands. */
function withStatusCommands<Name extends string, Input, ContextInput, E, R>(
  command: Command.Command<Name, Input, ContextInput, E, R>,
  parentPath: ReadonlyArray<string> = [],
): Command.Command<Name, Input, ContextInput, E, R> {
  const path = [...parentPath, command.name];
  if (command.subcommands.length === 0) {
    return command.pipe(
      Command.provideEffectDiscard(
        Effect.flatMap(ProgramStatus, (session) =>
          Effect.sync(() => session.begin(path.slice(1).join(" "))),
        ),
      ),
    );
  }
  const children = command.subcommands.flatMap<Command.Command.SubcommandEntry>((group) => {
    const commands = group.commands.map((child) => withStatusCommands(child, path));
    return group.group === undefined ? commands : [{ group: group.group, commands }];
  });
  // SAFETY: reattaching the same tree preserves its input, error and service contracts.
  return command.pipe(Command.withSubcommands(children)) as Command.Command<
    Name,
    Input,
    ContextInput,
    E,
    R
  >;
}

/**
 * A command line the parser refused, or a request for help: the framework has printed it and no
 * command ran. A handler's own `UserError` is a failed run.
 */
const isUsageError = (error: unknown) =>
  CliError.isCliError(error) && !Predicate.isTagged(error, "UserError");

/** Report failures, then publish the outcome after command resources have finished cleanup. */
export const runCli = <Name extends string, Input, ContextInput, E, R>(
  root: Command.Command<Name, Input, ContextInput, E, R>,
  version: string,
  args: ReadonlyArray<string>,
  statusOutput?: StatusOutput,
) => {
  const command = withStatusCommands(root);
  const output = new TerminalOutput();
  return Effect.sync(() => normalizeCommandAlias(args)).pipe(
    Effect.flatMap((normalized) =>
      Command.runWith(command, { version })(normalized.length === 0 ? ["--help"] : normalized),
    ),
    Effect.provide([commandHelpLayer(command), BunServices.layer]),
    Effect.scoped,
    withCredentialsReadOnce,
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.interrupt;
      }
      return Effect.flatMap(ProgramStatus, (session) =>
        Effect.sync(() => {
          const errors = cause.reasons
            .flatMap((reason) =>
              Cause.isFailReason(reason)
                ? [reason.error]
                : Cause.isDieReason(reason)
                  ? [reason.defect]
                  : [],
            )
            .filter(
              (error) => !Terminal.isQuitError(error instanceof CliFailure ? error.cause : error),
            );
          if (errors.length === 0) {
            session.cancel();
            process.exitCode = 130;
            return;
          }
          process.exitCode = 1;
          // An alert calls the user back to a run that failed. A usage error returns at once,
          // so it stays silent, also when reporting is off and the alert would be a bell.
          if (!errors.every(isUsageError)) {
            session.alert("error");
          }
          for (const error of errors) {
            if (!CliError.isCliError(error)) {
              console.error(ui.error(errorMessage(error)));
            }
          }
        }),
      );
    }),
    Effect.ensuring(Effect.sync(() => output.finish())),
    Effect.provideService(Output, output),
    Effect.provideService(Style, ui),
    Effect.provideService(RootCommand, root),
    withProgramStatus({
      app: "outfitting-manager",
      titlePrefix: "Outfitting Manager",
      disableEnv: "OUTFITTING_PROGRAM_STATUS",
      output: statusOutput,
    }),
  );
};
