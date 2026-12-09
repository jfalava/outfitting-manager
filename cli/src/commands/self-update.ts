import { Command } from "effect/cli";

import { restartsAfterRun } from "@/report/restarts";
import { upgrade } from "@/upgrade";

export const makeSelfUpdateCommand = (currentVersion: string) =>
  Command.make("self-update", {}, () => upgrade(currentVersion).pipe(restartsAfterRun())).pipe(
    Command.withDescription("Check for and install the latest outfitting-manager release."),
    Command.withAlias("upgrade"),
  );
