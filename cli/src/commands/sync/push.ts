import { Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { kindArgument } from "@/commands/sync/arguments";
import { reportAfterRun } from "@/report/report";
import { pushLockfile } from "@/sync";

export const pushCommand = Command.make(
  "push",
  {
    kind: kindArgument,
    path: Argument.File("path", { mustExist: true }).pipe(
      Argument.optional,
      Argument.withDescription(
        "File to upload; required for a single kind, omitted when kind is all.",
      ),
    ),
    ifMatch: Flag.String("if-match").pipe(
      Flag.optional,
      Flag.withDescription("Only promote when the current hash matches this SHA-256."),
    ),
    takeOver: Flag.Boolean("take-over").pipe(
      Flag.withDefault(false),
      Flag.withDescription(
        "Reclaim this machine ID from the machine that holds it, such as after a reinstall.",
      ),
    ),
  },
  ({ kind, path, ifMatch, takeOver }) =>
    pushLockfile({
      kind: Option.getOrUndefined(kind),
      path: Option.getOrUndefined(path),
      ifMatch: Option.getOrUndefined(ifMatch),
      takeOver,
    }).pipe(reportAfterRun(["machine", "nix"])),
).pipe(
  Command.withDescription(
    "Upload and promote lockfile snapshot(s) for this machine. Omit kind (or pass all) to push every known local lock path that exists.",
  ),
);
