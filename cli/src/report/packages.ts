import type { BrewSection, BunSection, OutdatedPackage } from "@outfitting/contract";
import { Schema } from "effect";

import type { MeasureContext } from "@/report/context";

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
