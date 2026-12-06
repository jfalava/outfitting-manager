import { readdir } from "node:fs/promises";
import { join } from "node:path";

import type { FontsSection } from "@outfitting/contract";

import { isNotFound } from "@/errors";
import { FONT_EXTENSIONS } from "@/fonts/constants";
import type { MeasureContext } from "@/report/context";

/**
 * Where the macOS post-install script installs private fonts: each archive path
 * `fonts/<family>/<file>` becomes `/Library/Fonts/<family>/<file>`.
 */
export const MACOS_PRIVATE_FONTS_DIRECTORY = "/Library/Fonts";

const isFontFile = (name: string) =>
  FONT_EXTENSIONS.some((extension) => name.toLowerCase().endsWith(extension));

/** Font files below `directory`'s subdirectories, as `/`-separated paths relative to it. */
async function subdirectoryFonts(directory: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(directory, prefix), { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        return subdirectoryFonts(directory, path);
      }
      // Top-level files are not from the private archive, which always has a family directory.
      return prefix !== "" && entry.isFile() && isFontFile(entry.name) ? [path] : [];
    }),
  );
  return nested.flat();
}

/**
 * The `fonts` section on macOS: the private font files installed for all users. `fleet` compares
 * them with the published inventory, so a machine that has not reported since a publish still
 * shows what it lacks.
 */
export async function measureFonts(
  context: MeasureContext,
  directory = MACOS_PRIVATE_FONTS_DIRECTORY,
): Promise<FontsSection | undefined> {
  if (context.platform !== "macos") {
    return undefined;
  }
  try {
    return { directory, files: (await subdirectoryFonts(directory)).toSorted() };
  } catch (error) {
    if (isNotFound(error)) {
      return { directory, files: [] };
    }
    throw error;
  }
}
