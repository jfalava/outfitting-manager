import { OutdatedPackage } from "@outfitting/contract";
import type { BrewSection, BunSection, ScoopSection, WingetSection } from "@outfitting/contract";
import { Schema } from "effect";

import type { RunCommandResult } from "@/process";
import type { MeasureContext } from "@/report/context";
import { runScoopCommand, scoopScriptPath } from "@/update/scoop-command";
import { isNewerVersion } from "@/upgrade/version";

/** One entry of `brew outdated --json=v2`; formulae and casks share these keys. */
const BrewOutdatedEntry = Schema.Struct({
  name: Schema.String,
  installed_versions: Schema.Array(Schema.String),
  current_version: Schema.String,
  pinned: Schema.optionalKey(Schema.Boolean),
});

const BrewOutdated = Schema.Struct({
  formulae: Schema.Array(BrewOutdatedEntry),
  casks: Schema.Array(BrewOutdatedEntry),
});

const decodeBrewOutdated = Schema.decodeUnknownSync(Schema.fromJsonString(BrewOutdated));

function brewPackage(entry: typeof BrewOutdatedEntry.Type): OutdatedPackage {
  return {
    name: entry.name,
    installed: entry.installed_versions.join(", "),
    latest: entry.current_version,
    pinned: entry.pinned ?? false,
  };
}

/** Parse `brew outdated --json=v2`. */
export function parseBrewOutdated(output: string): Omit<BrewSection, "fetched"> {
  const outdated = decodeBrewOutdated(output);
  return {
    formulae: outdated.formulae.map(brewPackage),
    casks: outdated.casks.map(brewPackage),
  };
}

/** Homebrew must not update itself while only being asked what is outdated. */
const BREW_ENV = { ...process.env, HOMEBREW_NO_AUTO_UPDATE: "1", HOMEBREW_NO_ENV_HINTS: "1" };

/** The `brew` section, or nothing on a machine without Homebrew. */
export async function measureBrew(context: MeasureContext): Promise<BrewSection | undefined> {
  if ((await context.which("brew")) === undefined) {
    return undefined;
  }
  if (context.refresh) {
    const update = await context.run("brew", ["update", "--quiet"], {
      inherit: false,
      env: BREW_ENV,
    });
    if (update.code !== 0) {
      throw new Error(`brew update failed (exit ${update.code}): ${update.stderr.trim()}`);
    }
  }
  const result = await context.run("brew", ["outdated", "--json=v2"], {
    inherit: false,
    env: BREW_ENV,
  });
  if (result.code !== 0) {
    throw new Error(`brew outdated failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return { ...parseBrewOutdated(result.stdout), fetched: context.refresh };
}

/** A table row's cells, without the outer pipes. */
function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

const isTableRow = (line: string) => line.trimStart().startsWith("|");
const isRule = (cells: ReadonlyArray<string>) => cells.every((cell) => /^-*$/.test(cell));

/**
 * Parse the table `bun outdated -g` prints, which has no JSON form. Columns are found by their
 * header, so a new column does not shift the others. A dependency-type suffix such as ` (dev)` is
 * dropped from the name.
 */
export function parseBunOutdated(output: string): OutdatedPackage[] {
  const rows = output
    .split("\n")
    .filter(isTableRow)
    .map(tableCells)
    .filter((cells) => !isRule(cells));
  const [header, ...entries] = rows;
  if (header === undefined) {
    return [];
  }
  const column = (name: string) => {
    const index = header.findIndex((cell) => cell.toLowerCase() === name);
    if (index === -1) {
      throw new Error(`bun outdated printed no ${name} column: ${header.join(", ")}`);
    }
    return index;
  };
  const [name, current, latest] = [column("package"), column("current"), column("latest")];
  return entries.map((cells) => ({
    name: (cells[name] ?? "").replace(/ \((dev|peer|optional)\)$/, ""),
    installed: cells[current] ?? "",
    latest: cells[latest] ?? "",
  }));
}

/** The `bun` section, or nothing on a machine without Bun. Always asks the npm registry. */
export async function measureBun(context: MeasureContext): Promise<BunSection | undefined> {
  if ((await context.which("bun")) === undefined) {
    return undefined;
  }
  const result = await context.run("bun", ["outdated", "--global"], {
    inherit: false,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.code !== 0) {
    throw new Error(`bun outdated -g failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return { packages: parseBunOutdated(result.stdout) };
}

/** A PowerShell single-quoted string, in which nothing is expanded. */
const powerShellLiteral = (value: string) => `'${value.replaceAll("'", "''")}'`;

/**
 * Run a PowerShell 7 script that prints UTF-8. The script is passed encoded, so none of it is
 * quoted on the command line. Without `-OutputFormat Text`, an encoded command writes its errors
 * to the redirected stderr as CLIXML, and an SSH session colors them unless told not to.
 */
function runPwsh(context: MeasureContext, script: string): Promise<RunCommandResult> {
  const encoded = Buffer.from(
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8\n$PSStyle.OutputRendering = 'PlainText'\n${script}`,
    "utf16le",
  ).toString("base64");
  return context.run(
    "pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
    { inherit: false },
  );
}

/** How the WinGet script exits when the Microsoft.WinGet.Client module cannot be loaded. */
const NO_WINGET_MODULE = 3;

/**
 * How the WinGet script exits when Get-WinGetPackage fails and the module's version differs from
 * WinGet's; stderr then holds both. An elevated session, such as an admin's SSH login, needs them
 * to match (microsoft/winget-cli#6560: "Failed to create instance: -2147023174"). Checked only
 * after a failure, because a session that is not elevated works with any pair.
 */
const WINGET_VERSION_MISMATCH = 4;

/**
 * Prints the `winget` section without `fetched`: every installed package in a WinGet source whose
 * newest catalog version is newer, by ID, and how many such packages have an unknown installed
 * version. Versions are compared by WinGet itself. `IsUpdateAvailable` is not used: it left out an
 * update `winget upgrade` lists (Mega.MEGASync 6.5.0 to 6.7.1.0, module 1.29.280).
 */
const WINGET_OUTDATED = `
$ErrorActionPreference = 'Stop'
try { Import-Module Microsoft.WinGet.Client } catch { [Console]::Error.WriteLine($_); exit ${NO_WINGET_MODULE} }
try { $installed = @(Get-WinGetPackage) } catch {
  $module = (Get-Module Microsoft.WinGet.Client).Version.ToString()
  $winget = (& winget --version) -replace '^v', ''
  if ($module -ne $winget) { [Console]::Error.WriteLine("$module $winget"); exit ${WINGET_VERSION_MISMATCH} }
  throw
}
$cataloged = @($installed | Where-Object { $_.AvailableVersions.Count -gt 0 })
$known = @($cataloged | Where-Object InstalledVersion -ne 'Unknown')
$outdated = @($known | Where-Object { $_.CompareToVersion($_.AvailableVersions[0]) -eq 'Lesser' } | ForEach-Object {
  [ordered]@{ name = $_.Id; installed = $_.InstalledVersion; latest = $_.AvailableVersions[0] }
})
$section = [ordered]@{ packages = $outdated; unknown_version = $cataloged.Count - $known.Count }
ConvertTo-Json -InputObject $section -Compress -Depth 3
`;

const decodeWingetOutdated = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ packages: Schema.Array(OutdatedPackage), unknown_version: Schema.Int }),
  ),
);

/** Which of the two to update, from the `<module> <winget>` line the WinGet script last printed. */
function wingetVersionMismatch(stderr: string): Error {
  const [module = "?", winget = "?"] = (stderr.trim().split(/\r?\n/).at(-1) ?? "").split(" ");
  // WinGet usually updates itself first, so an unreadable pair points at the module too.
  const wingetIsNewer = (() => {
    try {
      return isNewerVersion(winget, module);
    } catch {
      return true;
    }
  })();
  const fix = wingetIsNewer
    ? `update the module with \`Update-PSResource Microsoft.WinGet.Client -Version ${winget}\``
    : "update WinGet with `winget upgrade Microsoft.AppInstaller`";
  return new Error(
    `Microsoft.WinGet.Client ${module} does not match WinGet ${winget}, which an elevated session such as an SSH login needs; ${fix}`,
  );
}

/** The `winget` section on Windows, or nothing without WinGet. Needs Microsoft.WinGet.Client. */
export async function measureWinget(context: MeasureContext): Promise<WingetSection | undefined> {
  if (context.platform !== "windows" || (await context.which("winget")) === undefined) {
    return undefined;
  }
  if (context.refresh) {
    const update = await context.run("winget", ["source", "update", "--disable-interactivity"], {
      inherit: false,
    });
    if (update.code !== 0) {
      throw new Error(
        `winget source update failed (exit ${update.code}): ${(update.stderr || update.stdout).trim()}`,
      );
    }
  }
  const result = await runPwsh(context, WINGET_OUTDATED);
  if (result.code === NO_WINGET_MODULE) {
    throw new Error(
      "the Microsoft.WinGet.Client PowerShell module is not installed; install it with `Install-PSResource Microsoft.WinGet.Client`",
    );
  }
  if (result.code === WINGET_VERSION_MISMATCH) {
    throw wingetVersionMismatch(result.stderr);
  }
  if (result.code !== 0) {
    throw new Error(`Get-WinGetPackage failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return { ...decodeWingetOutdated(result.stdout), fetched: context.refresh };
}

/** One app as `scoop status` emits it (Scoop 0.6.0, `libexec/scoop-status.ps1`). */
const ScoopStatusEntry = Schema.Struct({
  Name: Schema.String,
  "Installed Version": Schema.NullOr(Schema.String),
  /** Empty unless a newer version is in the app's bucket. */
  "Latest Version": Schema.NullOr(Schema.String),
  /** Such as `Held package` or `Install failed`, joined with commas. */
  Info: Schema.NullOr(Schema.String),
});

const decodeScoopStatus = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(ScoopStatusEntry)),
);

/**
 * The outdated apps in `scoop status` printed as JSON. It also lists apps that are only
 * deprecated, failed or missing dependencies; those are left out.
 */
export function parseScoopStatus(output: string): OutdatedPackage[] {
  return decodeScoopStatus(output).flatMap((entry) => {
    const latest = entry["Latest Version"];
    return latest
      ? [
          {
            name: entry.Name,
            installed: entry["Installed Version"] ?? "",
            latest,
            pinned: (entry.Info ?? "").includes("Held package"),
          },
        ]
      : [];
  });
}

/**
 * The `scoop` section on Windows, or nothing without Scoop. Refreshing runs `scoop update`, which
 * updates Scoop and its buckets but no app; the status itself never fetches.
 */
export async function measureScoop(context: MeasureContext): Promise<ScoopSection | undefined> {
  const shim = context.platform === "windows" ? await context.which("scoop") : undefined;
  if (shim === undefined) {
    return undefined;
  }
  if (context.refresh) {
    const update = await runScoopCommand(context.run, shim, ["update"], { inherit: false });
    if (update.code !== 0) {
      throw new Error(
        `scoop update failed (exit ${update.code}): ${(update.stderr || update.stdout).trim()}`,
      );
    }
  }
  const script = `ConvertTo-Json -InputObject @(& ${powerShellLiteral(scoopScriptPath(shim))} status --local 6>$null) -Compress`;
  const result = await runPwsh(context, script);
  if (result.code !== 0) {
    throw new Error(`scoop status failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return { packages: parseScoopStatus(result.stdout), fetched: context.refresh };
}
