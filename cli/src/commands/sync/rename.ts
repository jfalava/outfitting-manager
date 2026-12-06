import { Option } from "effect";
import { Argument, Command } from "effect/cli";

import { renameMachine } from "@/sync/rename";

export const renameCommand = Command.make(
  "rename",
  {
    id: Argument.String("id").pipe(
      Argument.optional,
      Argument.withDescription(
        "New machine ID; omit it to use this machine's Tailscale name, or to finish an unfinished rename.",
      ),
    ),
  },
  ({ id }) => renameMachine({ target: Option.getOrUndefined(id) }),
).pipe(
  Command.withDescription(
    "Move this machine to a new ID: copy its current lockfiles, set machine_id in config.toml, and delete the old ID and its history from the Worker.",
  ),
);
