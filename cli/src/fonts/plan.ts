import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";

import type { ArchiveFile, FontArchive } from "@/fonts/archive";
import { FONT_EXTENSIONS, RESERVED_FAMILIES } from "@/fonts/constants";
import {
  archivePathFor,
  fontExtension,
  isVariableFont,
  keepNamePath,
  readFontNames,
  slugifyName,
  variableArchivePath,
} from "@/fonts/names";
import type { FontFace } from "@/fonts/names";

export type FaceChange = "added" | "replaced" | "removed" | "unchanged";

export interface PlannedFace extends FontFace {
  readonly change: FaceChange;
}

export interface FontPlan {
  readonly files: ReadonlyArray<ArchiveFile>;
  readonly faces: ReadonlyArray<PlannedFace>;
}

/** A source file left out because another file in the folder holds the same face. */
export interface DuplicateFont {
  readonly skipped: string;
  readonly kept: string;
}

export interface PublishPlan extends FontPlan {
  readonly duplicates: ReadonlyArray<DuplicateFont>;
  /** Variable fonts left out because a static face, in the folder or archive, has their PostScript name. */
  readonly skippedVariables: ReadonlyArray<DuplicateFont>;
}

export interface IncomingFont {
  readonly sourcePath: string;
  readonly relativePath: string;
  readonly bytes: Uint8Array;
}

/** The fonts in a source folder, and the other files in it that are not hidden. */
export interface IncomingFolder {
  readonly fonts: ReadonlyArray<IncomingFont>;
  readonly skipped: ReadonlyArray<string>;
}

interface IncomingFace {
  readonly source: IncomingFont;
  readonly file: ArchiveFile;
  readonly face: FontFace;
  readonly variable: boolean;
}

export interface PublishOptions {
  readonly keepNames: boolean;
  readonly allowSystemNames: boolean;
}

const SKIP_NAME_PREFIXES = [".", "._"];
const SKIP_BASENAMES = new Set(["license", "licence", "readme", "copying", "authors", "notice"]);

function familyStyleKey(family: string, style: string): string {
  return `${family.toLowerCase()}\0${style.toLowerCase()}`;
}

function isReservedFamily(family: string): boolean {
  return RESERVED_FAMILIES.some((reserved) => reserved.toLowerCase() === family.toLowerCase());
}

function isHidden(relativePath: string): boolean {
  return relativePath
    .split("/")
    .some((part) => SKIP_NAME_PREFIXES.some((prefix) => part.startsWith(prefix)));
}

function isDocument(relativePath: string): boolean {
  const base = relativePath.split("/").at(-1)?.toLowerCase() ?? "";
  return SKIP_BASENAMES.has(base.replace(/\.[^.]+$/, ""));
}

/** Counts files by extension, most common first, such as "6 .woff2, 1 .zip, 1 other". */
export function describeFiles(paths: ReadonlyArray<string>): string {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const extension = /\.[^./]+$/.exec(path)?.[0].toLowerCase() ?? "other";
    counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return [...counts]
    .toSorted(([left, a], [right, b]) => b - a || left.localeCompare(right))
    .map(([extension, count]) => `${count} ${extension}`)
    .join(", ");
}

/** A font file found in a source path, named relative to the folder it was found in. */
export type FoundFont = Omit<IncomingFont, "bytes">;

/**
 * The font files in `paths`: a folder with its subfolders, a file as itself. Hidden files and
 * folders are left out, and other files that are not OpenType fonts are `skipped`.
 */
export async function findFontFiles(
  paths: ReadonlyArray<string>,
): Promise<{ fonts: FoundFont[]; skipped: string[] }> {
  const fonts: FoundFont[] = [];
  const skipped: string[] = [];
  const consider = (sourcePath: string, relativePath: string) => {
    if (isHidden(relativePath)) {
      return;
    }
    if (isDocument(relativePath) || fontExtension(relativePath) === undefined) {
      skipped.push(relativePath);
      return;
    }
    fonts.push({ sourcePath, relativePath });
  };
  const walk = async (root: string, current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".")) {
          await walk(root, fullPath);
        }
      } else if (entry.isFile()) {
        consider(fullPath, relative(root, fullPath).replaceAll("\\", "/"));
      }
    }
  };

  for (const path of paths) {
    if ((await stat(path)).isDirectory()) {
      await walk(path, path);
    } else {
      consider(path, basename(path));
    }
  }
  return { fonts, skipped };
}

/** The fonts in `paths`, as `findFontFiles` finds them, with their bytes. */
export async function collectIncomingFonts(paths: ReadonlyArray<string>): Promise<IncomingFolder> {
  const { fonts, skipped } = await findFontFiles(paths);
  if (fonts.length === 0) {
    const holds = skipped.length === 0 ? "" : ` It holds ${describeFiles(skipped)}.`;
    throw new Error(`No OpenType fonts found in ${paths.join(", ")}.${holds}`);
  }
  const collected: IncomingFont[] = [];
  for (const font of fonts) {
    collected.push({ ...font, bytes: new Uint8Array(await readFile(font.sourcePath)) });
  }
  return { fonts: collected, skipped };
}

function incomingFace(incoming: IncomingFont, keepNames: boolean): IncomingFace {
  const names = readFontNames(incoming.bytes, incoming.sourcePath);
  const extension = fontExtension(incoming.relativePath);
  if (extension === undefined) {
    throw new Error(`Unsupported font extension: ${incoming.sourcePath}`);
  }
  const variable = isVariableFont(incoming.bytes);
  const path = keepNames
    ? keepNamePath(incoming.relativePath)
    : variable
      ? variableArchivePath(names.family, incoming.relativePath, extension)
      : archivePathFor(names.family, names.style, extension);
  return {
    source: incoming,
    file: { path, bytes: incoming.bytes },
    face: { ...names, path },
    variable,
  };
}

const formatRank = (entry: IncomingFace) =>
  FONT_EXTENSIONS.indexOf(fontExtension(entry.source.relativePath) ?? FONT_EXTENSIONS[0]);

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);

/**
 * Keeps one file per face when a folder ships it more than once: in another format, the first of
 * FONT_EXTENSIONS wins (.otf over .ttf); in the same format, only a byte-identical copy goes. Files
 * that share a PostScript name but not family and style, or differ in the same format, all stay so
 * the collision checks refuse them.
 */
function dropDuplicateFaces(incoming: ReadonlyArray<IncomingFace>) {
  const kept: IncomingFace[] = [];
  const duplicates: DuplicateFont[] = [];
  for (const entry of incoming.toSorted((left, right) => formatRank(left) - formatRank(right))) {
    const twin = kept.find(
      (other) =>
        other.face.postscriptName === entry.face.postscriptName &&
        familyStyleKey(other.face.family, other.face.style) ===
          familyStyleKey(entry.face.family, entry.face.style) &&
        (formatRank(other) !== formatRank(entry) ||
          sameBytes(other.source.bytes, entry.source.bytes)),
    );
    if (twin === undefined) {
      kept.push(entry);
    } else {
      duplicates.push({
        skipped: entry.source.relativePath,
        kept: twin.source.relativePath,
      });
    }
  }
  return { kept, duplicates };
}

/**
 * Leaves out variable fonts whose PostScript name a static face in the folder or archive has.
 * A vendor often ships a variable font beside static ones, its default instance named like the
 * static Regular; the static faces win, so the variable font neither collides nor replaces one.
 */
function dropShadowedVariables(
  archive: FontArchive,
  files: ReadonlyMap<string, ArchiveFile>,
  kept: ReadonlyArray<IncomingFace>,
) {
  const staticNames = new Map<string, string>();
  for (const face of archive.faces) {
    const bytes = files.get(face.path)?.bytes;
    if (bytes !== undefined && !isVariableFont(bytes)) {
      staticNames.set(face.postscriptName, face.path);
    }
  }
  for (const entry of kept) {
    if (!entry.variable) {
      staticNames.set(entry.face.postscriptName, entry.source.relativePath);
    }
  }
  const skippedVariables: DuplicateFont[] = [];
  const incoming = kept.filter((entry) => {
    const shadow = entry.variable ? staticNames.get(entry.face.postscriptName) : undefined;
    if (shadow !== undefined) {
      skippedVariables.push({ skipped: entry.source.relativePath, kept: shadow });
    }
    return shadow === undefined;
  });
  return { incoming, skippedVariables };
}

function assertIncomingCollisions(faces: ReadonlyArray<FontFace>, allowSystemNames: boolean): void {
  const byPath = new Map<string, FontFace>();
  const byPostscript = new Map<string, FontFace>();
  const byFamilyStyle = new Map<string, FontFace>();

  for (const face of faces) {
    if (!allowSystemNames && isReservedFamily(face.family)) {
      throw new Error(
        `Refusing reserved system family "${face.family}". Pass --allow-system-names to override.`,
      );
    }
    const existingPath = byPath.get(face.path);
    if (existingPath !== undefined) {
      throw new Error(`Incoming fonts collide on archive path ${face.path}.`);
    }
    byPath.set(face.path, face);

    const existingPostscript = byPostscript.get(face.postscriptName);
    if (existingPostscript !== undefined && existingPostscript.path !== face.path) {
      throw new Error(
        `Incoming fonts collide on PostScript name ${face.postscriptName} (${existingPostscript.path} vs ${face.path}).`,
      );
    }
    byPostscript.set(face.postscriptName, face);

    const familyStyle = familyStyleKey(face.family, face.style);
    const existingFamilyStyle = byFamilyStyle.get(familyStyle);
    if (existingFamilyStyle !== undefined && existingFamilyStyle.path !== face.path) {
      throw new Error(
        `Incoming fonts collide on ${face.family} ${face.style} (${existingFamilyStyle.path} vs ${face.path}).`,
      );
    }
    byFamilyStyle.set(familyStyle, face);
  }
}

/** An archive face that `incoming` replaces: it sits at the same path or is the same face. */
function isSameFace(current: FontFace, incoming: FontFace): boolean {
  return (
    current.path === incoming.path ||
    current.postscriptName === incoming.postscriptName ||
    familyStyleKey(current.family, current.style) ===
      familyStyleKey(incoming.family, incoming.style)
  );
}

/**
 * Merges a folder's fonts into the archive. A font that matches an archive face by path,
 * PostScript name, or family and style replaces it, and the replaced file leaves the archive;
 * a byte-identical file at the same path stays unchanged. Replacing is planned, not refused:
 * the caller asks before applying it.
 */
export function planPublish(
  archive: FontArchive,
  incomingFonts: ReadonlyArray<IncomingFont>,
  options: PublishOptions,
): PublishPlan {
  const { kept, duplicates } = dropDuplicateFaces(
    incomingFonts.map((font) => incomingFace(font, options.keepNames)),
  );
  const files = new Map(archive.files.map((file) => [file.path, file]));
  const { incoming, skippedVariables } = dropShadowedVariables(archive, files, kept);
  assertIncomingCollisions(
    incoming.map((entry) => entry.face),
    options.allowSystemNames,
  );

  const faces = new Map(archive.faces.map((face) => [face.path, face]));
  const changes = new Map<string, FaceChange>(
    archive.faces.map((face) => [face.path, "unchanged"]),
  );
  const replacedBy = new Map<string, string>();

  for (const entry of incoming) {
    const matches = archive.faces.filter((current) => isSameFace(current, entry.face));
    const [current, other] = matches;
    if (other !== undefined) {
      throw new Error(
        `${entry.source.relativePath} matches ${matches.map((face) => face.path).join(" and ")} in the archive.`,
      );
    }
    if (current !== undefined) {
      const earlier = replacedBy.get(current.path);
      if (earlier !== undefined) {
        throw new Error(
          `${current.path} would be replaced by both ${earlier} and ${entry.face.path}.`,
        );
      }
      replacedBy.set(current.path, entry.face.path);
      const currentBytes = files.get(current.path)?.bytes;
      if (
        current.path === entry.face.path &&
        currentBytes !== undefined &&
        sameBytes(currentBytes, entry.file.bytes)
      ) {
        continue;
      }
      if (current.path !== entry.face.path) {
        files.delete(current.path);
        changes.set(current.path, "removed");
      }
    }
    files.set(entry.file.path, entry.file);
    faces.set(entry.face.path, entry.face);
    changes.set(entry.face.path, current === undefined ? "added" : "replaced");
  }

  const plannedFaces = [...faces.values()]
    .map((face) => ({ ...face, change: changes.get(face.path) ?? "unchanged" }))
    .toSorted((left, right) => left.path.localeCompare(right.path));

  return {
    files: [...files.values()].toSorted((left, right) => left.path.localeCompare(right.path)),
    faces: plannedFaces,
    duplicates,
    skippedVariables,
  };
}

function matchesRemoveTarget(face: FontFace, target: string, family: boolean): boolean {
  if (family) {
    return (
      slugifyName(face.family) === slugifyName(target) ||
      face.family.toLowerCase() === target.toLowerCase()
    );
  }
  return (
    face.path === target ||
    face.postscriptName === target ||
    `${face.family} ${face.style}` === target
  );
}

export function planRemove(
  archive: FontArchive,
  targets: ReadonlyArray<string>,
  family: boolean,
): FontPlan {
  if (targets.length === 0) {
    throw new Error("Provide at least one font name to remove.");
  }

  const remainingFiles: ArchiveFile[] = [];
  const remainingFaces: PlannedFace[] = [];
  const matched = new Set<string>();

  for (const face of archive.faces) {
    const hit = targets.find((target) => matchesRemoveTarget(face, target, family));
    if (hit === undefined) {
      const file = archive.files.find((candidate) => candidate.path === face.path);
      if (file === undefined) {
        throw new Error(`Archive is missing bytes for ${face.path}.`);
      }
      remainingFiles.push(file);
      remainingFaces.push({ ...face, change: "unchanged" });
      continue;
    }
    matched.add(hit);
    remainingFaces.push({ ...face, change: "removed" });
  }

  const unmatched = targets.filter((target) => !matched.has(target));
  if (unmatched.length > 0) {
    throw new Error(`No matching fonts for: ${unmatched.join(", ")}`);
  }
  if (remainingFiles.length === 0) {
    throw new Error("Refusing to publish an empty font archive.");
  }

  return {
    files: remainingFiles.toSorted((left, right) => left.path.localeCompare(right.path)),
    faces: remainingFaces.toSorted((left, right) => left.path.localeCompare(right.path)),
  };
}
