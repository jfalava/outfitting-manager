import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

import type { ArchiveFile, FontArchive } from "@/fonts/archive";
import { FONT_EXTENSIONS, RESERVED_FAMILIES } from "@/fonts/constants";
import {
  archivePathFor,
  fontExtension,
  keepNamePath,
  readFontNames,
  slugifyName,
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

export async function collectIncomingFonts(directory: string): Promise<IncomingFolder> {
  const collected: IncomingFont[] = [];
  const skipped: string[] = [];

  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) {
          continue;
        }
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        continue;
      }
      const relativePath = relative(directory, fullPath).replaceAll("\\", "/");
      if (isHidden(relativePath)) {
        continue;
      }
      if (isDocument(relativePath) || fontExtension(relativePath) === undefined) {
        skipped.push(relativePath);
        continue;
      }
      collected.push({
        sourcePath: fullPath,
        relativePath,
        bytes: new Uint8Array(await readFile(fullPath)),
      });
    }
  };

  await walk(directory);
  if (collected.length === 0) {
    const holds = skipped.length === 0 ? "" : ` It holds ${describeFiles(skipped)}.`;
    throw new Error(`No OpenType fonts found in ${directory}.${holds}`);
  }
  return { fonts: collected, skipped };
}

function incomingFace(incoming: IncomingFont, keepNames: boolean): IncomingFace {
  const names = readFontNames(incoming.bytes, incoming.sourcePath);
  const extension = fontExtension(incoming.relativePath);
  if (extension === undefined) {
    throw new Error(`Unsupported font extension: ${incoming.sourcePath}`);
  }
  const path = keepNames
    ? keepNamePath(incoming.relativePath)
    : archivePathFor(names.family, names.style, extension);
  return { source: incoming, file: { path, bytes: incoming.bytes }, face: { ...names, path } };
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
  const { kept: incoming, duplicates } = dropDuplicateFaces(
    incomingFonts.map((font) => incomingFace(font, options.keepNames)),
  );
  assertIncomingCollisions(
    incoming.map((entry) => entry.face),
    options.allowSystemNames,
  );

  const files = new Map(archive.files.map((file) => [file.path, file]));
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
