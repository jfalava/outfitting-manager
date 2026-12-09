import { Option } from "effect";
import { Command } from "effect/cli";

import { linuxUpdateOfflineFlag, linuxPackageManagerFlag } from "@/commands/linux-flags";
import { restartsAndReportAfterRun } from "@/report/report";
import { updateLinux } from "@/update/linux";

/** Upgrade installed Linux packages with the detected or selected manager. */
export const makeLinuxUpdateCommand = () =>
  Command.make(
    "update",
    { packageManager: linuxPackageManagerFlag, offline: linuxUpdateOfflineFlag },
    ({ packageManager, offline }) =>
      updateLinux({
        packageManager: Option.getOrUndefined(packageManager),
        offline,
      }).pipe(restartsAndReportAfterRun(["machine"])),
  ).pipe(
    Command.withDescription(
      "Upgrade installed native packages; choose apt or pacman with --package-manager.",
    ),
  );
