import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Console, Effect, Option, Schema } from "effect";

import { loadConfig } from "@/config";
import type { ManagerConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure, errorMessage } from "@/errors";
import { runCommand, which } from "@/process";
import type { WindowsWingetPackage } from "@/source/windows-manifest";
import { ui } from "@/ui";
import { publishWindowsLock, recordWindowsOperation, wingetIdentity } from "@/update/windows-lock";
import type { WindowsPackageAction } from "@/update/windows-lock";

const WingetExportSchema = Schema.Struct({
  Sources: Schema.ArrayEnsure(
    Schema.Struct({
      SourceDetails: Schema.optionalKey(Schema.Struct({ Name: Schema.String })),
      Packages: Schema.ArrayEnsure(Schema.Struct({ PackageIdentifier: Schema.String })),
    }),
  ),
});

const decodeWingetExport = Schema.decodeUnknownOption(WingetExportSchema);

/** The packages in a `winget export` file, once per ID and source, sorted by ID. */
export function parseWingetExport(content: string): WindowsWingetPackage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Unable to parse WinGet export: ${errorMessage(error)}`, { cause: error });
  }
  const decoded = decodeWingetExport(parsed);
  if (Option.isNone(decoded)) {
    throw new Error("WinGet export must contain valid package sources.");
  }
  const packages = new Map<string, WindowsWingetPackage>();
  for (const source of decoded.value.Sources) {
    for (const { PackageIdentifier: name } of source.Packages) {
      const entry: WindowsWingetPackage =
        source.SourceDetails?.Name.toLowerCase() === "msstore"
          ? { name, source: "msstore" }
          : { name };
      packages.set(wingetIdentity(entry.name, entry.source), entry);
    }
  }
  return [...packages.values()].toSorted((left, right) =>
    left.name.localeCompare(right.name, "en"),
  );
}

/**
 * Installed packages as `winget export` names them. `diff` and `apply` both decide what is
 * installed from this, so they agree. `winget list --id <id> --exact` is looser: it also
 * matches other builds WinGet relates to the ID, such as Mozilla.Firefox.es-MX for
 * Mozilla.Firefox.
 */
export async function installedWingetPackages(
  run: typeof runCommand,
  executable: string,
): Promise<WindowsWingetPackage[]> {
  const directory = await mkdtemp(join(tmpdir(), "outfitting-winget-export-"));
  const path = join(directory, "winget.json");
  try {
    const result = await run(
      executable,
      ["export", "--output", path, "--accept-source-agreements"],
      { inherit: false },
    );
    if (result.code !== 0) {
      throw new Error(
        `winget export failed (exit ${result.code}): ${result.stderr || result.stdout}`.trim(),
      );
    }
    return parseWingetExport(await readFile(path, "utf8"));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

/** `wingetIdentity` of every installed package. */
export async function installedWingetIdentities(
  run: typeof runCommand,
  executable: string,
): Promise<Set<string>> {
  const packages = await installedWingetPackages(run, executable);
  return new Set(packages.map((entry) => wingetIdentity(entry.name, entry.source)));
}

/**
 * Why an uninstall that exited 0 still failed. Some uninstallers return before they finish,
 * or open their own window when WinGet has no silent command for them (Firefox's helper.exe).
 */
export function wingetUninstallLeftPackage(name: string): string {
  return `winget uninstall ${name} exited 0, but WinGet still lists ${name}; its uninstaller may have opened its own window or still be finishing`;
}

const UPGRADE_ALL_ARGS = [
  "upgrade",
  "--all",
  "--accept-source-agreements",
  "--accept-package-agreements",
];

export function wingetPackageArgs(
  action: WindowsPackageAction,
  name: string,
  source?: "winget" | "msstore",
): string[] {
  return [
    action,
    "--id",
    name,
    "--exact",
    ...(source === undefined ? [] : ["--source", source]),
    "--accept-source-agreements",
    ...(action === "uninstall" ? [] : ["--accept-package-agreements"]),
  ];
}

export interface UpdateWingetOptions {
  config?: ManagerConfig;
  noPush?: boolean;
  run?: typeof runCommand;
  which?: typeof which;
}

/** Upgrade every installed WinGet package and optionally record the operation. */
export const updateWinget = (options: UpdateWingetOptions = {}) =>
  Effect.gen(function* () {
    const run = options.run ?? runCommand;
    const whichFn = options.which ?? which;
    const wingetPath = yield* tryPromise(() => whichFn("winget"));
    if (wingetPath === undefined) {
      return yield* new CliFailure({ message: "WinGet is not installed or not in PATH." });
    }

    const config = options.config ?? (yield* tryPromise(() => loadConfig()));
    yield* Console.log(ui.heading("Updating WinGet packages…"));
    const result = yield* tryPromise(() => run("winget", UPGRADE_ALL_ARGS, { inherit: true }));
    if (result.code !== 0) {
      return yield* new CliFailure({
        message:
          `winget ${UPGRADE_ALL_ARGS.join(" ")} failed (exit ${result.code}): ${result.stderr || result.stdout}`.trim(),
      });
    }

    yield* tryPromise(() =>
      recordWindowsOperation({
        config,
        manager: "winget",
        action: "upgrade",
        name: "*",
        args: UPGRADE_ALL_ARGS,
        status: "success",
        exitCode: 0,
      }),
    );
    yield* publishWindowsLock(config, options.noPush);
    yield* Console.log(ui.success("WinGet update complete."));
  });
