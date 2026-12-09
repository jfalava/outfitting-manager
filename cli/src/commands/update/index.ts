import { Command, Flag } from "effect/cli";

import { reportAfterRun } from "@/report/report";
import { restartsAfterRun } from "@/report/restarts";
import { updateBrew } from "@/update/brew";

/** Upgrade installed Homebrew packages. */
export const makeMacosUpdateCommand = () =>
  Command.make(
    "update",
    {
      noPush: Flag.Boolean("no-push").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Skip pushing the observed Homebrew inventory."),
      ),
    },
    ({ noPush }) =>
      updateBrew({ noPush }).pipe(
        restartsAfterRun(),
        reportAfterRun(["machine", "brew", "restarts"]),
      ),
  ).pipe(Command.withDescription("Upgrade installed Homebrew packages."));
