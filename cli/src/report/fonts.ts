import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { FontsSection } from "@outfitting/contract";

import { isNotFound } from "@/errors";
import { FONT_EXTENSIONS } from "@/fonts/constants";
import { readPostscriptNames } from "@/fonts/names";
import type { MeasureContext } from "@/report/context";

/** Where macOS looks for fonts for all users and for this user. */
export function macosFontDirectories(home = homedir()): string[] {
  return ["/Library/Fonts", join(home, "Library", "Fonts")];
}

/** Where Windows installs fonts for all users and, since Windows 10 1809, for this user. */
export function windowsFontDirectories(
  systemRoot = process.env.SystemRoot ?? String.raw`C:\Windows`,
  localAppData = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"),
): string[] {
  return [join(systemRoot, "Fonts"), join(localAppData, "Microsoft", "Windows", "Fonts")];
}

/** Fonts read at once, well under macOS's default limit of 256 open files. */
const READ_BATCH = 32;

const isFontFile = (name: string) =>
  FONT_EXTENSIONS.some((extension) => name.toLowerCase().endsWith(extension));

/**
 * Font files below `directory`, at any depth. Hidden entries are skipped: macOS keeps fonts it
 * refused in `.quarantine`, which it does not load.
 */
async function fontFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) {
      return [];
    }
    throw error;
  }
  const nested = await Promise.all(
    entries
      .filter((entry) => !entry.name.startsWith("."))
      .map(async (entry) => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) {
          return fontFiles(path);
        }
        return entry.isFile() && isFontFile(entry.name) ? [path] : [];
      }),
  );
  return nested.flat();
}

/** A font file's PostScript names, or undefined when they cannot be read. */
async function fileNames(path: string): Promise<string[] | undefined> {
  try {
    return await readPostscriptNames(path);
  } catch {
    return undefined;
  }
}

/** Read names `READ_BATCH` files at a time, until `signal` aborts. */
async function postscriptNames(
  paths: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
): Promise<Array<string[] | undefined>> {
  const batches = Array.from({ length: Math.ceil(paths.length / READ_BATCH) }, (_, index) =>
    paths.slice(index * READ_BATCH, (index + 1) * READ_BATCH),
  );
  return batches.reduce<Promise<Array<string[] | undefined>>>(async (done, batch) => {
    const names = await done;
    signal?.throwIfAborted();
    return [...names, ...(await Promise.all(batch.map(fileNames)))];
  }, Promise.resolve([]));
}

/**
 * The PostScript names of the fonts in `directories`, sorted and without repeats, and how many
 * font files had no readable name. Installed fonts match the inventory by PostScript name, since
 * installers used whatever file names and folders they liked. A variable font counts as every
 * style it names, since apps offer those like separate fonts.
 */
export async function installedFonts(directories: ReadonlyArray<string>, signal?: AbortSignal) {
  const files = (await Promise.all(directories.map(fontFiles))).flat();
  const names = await postscriptNames(files, signal);
  const readable = names.filter((name) => name !== undefined);
  return {
    postscriptNames: [...new Set(readable.flat())].toSorted(),
    unreadable: names.length - readable.length,
  };
}

/**
 * The `fonts` section on macOS: the fonts installed for all users and for this user. `fleet`
 * compares them with the published inventory.
 */
export async function measureFonts(
  context: MeasureContext,
  directories = macosFontDirectories(),
): Promise<FontsSection | undefined> {
  if (context.platform !== "macos") {
    return undefined;
  }
  const { postscriptNames: names, unreadable } = await installedFonts(directories);
  return { directories, postscript_names: names, unreadable };
}
