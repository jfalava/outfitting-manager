import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";

import { errorMessage } from "@/errors";
import { FONT_EXTENSIONS } from "@/fonts/constants";
import type { FontExtension } from "@/fonts/constants";

const NAME_ID_FAMILY = 1;
const NAME_ID_STYLE = 2;
const NAME_ID_POSTSCRIPT = 6;
const NAME_ID_TYPOGRAPHIC_FAMILY = 16;
const NAME_ID_TYPOGRAPHIC_STYLE = 17;
const NAME_ID_VARIATIONS_PREFIX = 25;

const PLATFORM_UNICODE = 0;
const PLATFORM_MACINTOSH = 1;
const PLATFORM_WINDOWS = 3;

type OpenTypeEncoding = "utf-16be" | "mac" | "latin1";

function openTypeTextDecoder(encoding: OpenTypeEncoding): TextDecoder {
  // SAFETY: utf-16be, mac and latin1 are all WHATWG encoding labels TextDecoder accepts.
  return new TextDecoder(encoding as ConstructorParameters<typeof TextDecoder>[0]);
}

export interface FontNameRecord {
  readonly family: string;
  readonly style: string;
  readonly postscriptName: string;
}

export interface FontFace extends FontNameRecord {
  readonly path: string;
}

export function fontExtension(path: string): FontExtension | undefined {
  const lower = path.toLowerCase();
  return FONT_EXTENSIONS.find((extension) => lower.endsWith(extension));
}

export function slugifyName(value: string): string {
  const slug = value
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll(/[ _]+/g, "-")
    .replaceAll(/[^a-z0-9.-]+/g, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-|-$/g, "");
  if (slug.length === 0) {
    throw new Error(`Unable to slugify font name "${value}".`);
  }
  return slug;
}

export function archivePathFor(family: string, style: string, extension: FontExtension): string {
  const familySlug = slugifyName(family);
  const styleSlug = slugifyName(style);
  return `fonts/${familySlug}/${familySlug}-${styleSlug}${extension}`;
}

export function keepNamePath(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/").replaceAll(/^\/+/g, "");
  const parts = normalized.split("/").filter((part) => part.length > 0 && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error(`Refusing source path with parent segments: ${relativePath}`);
  }
  const fileName = parts.at(-1);
  if (fileName === undefined) {
    throw new Error(`Unable to keep source name for ${relativePath}.`);
  }
  const extension = fontExtension(fileName);
  if (extension === undefined) {
    throw new Error(`Unsupported font extension: ${relativePath}`);
  }
  const stem = fileName.slice(0, -extension.length);
  const slugged = parts.slice(0, -1).map(slugifyName);
  slugged.push(`${slugifyName(stem)}${extension.toLowerCase()}`);
  return `fonts/${slugged.join("/")}`;
}

function readUint16(view: DataView, offset: number): number {
  if (offset + 2 > view.byteLength) {
    throw new Error("Truncated OpenType table.");
  }
  return view.getUint16(offset, false);
}

function readUint32(view: DataView, offset: number): number {
  if (offset + 4 > view.byteLength) {
    throw new Error("Truncated OpenType table.");
  }
  return view.getUint32(offset, false);
}

function tagAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function decodeNameBytes(platformId: number, encodingId: number, bytes: Uint8Array): string {
  if (platformId === PLATFORM_UNICODE || platformId === PLATFORM_WINDOWS) {
    return openTypeTextDecoder("utf-16be").decode(bytes).replaceAll("\u0000", "").trim();
  }
  if (platformId === PLATFORM_MACINTOSH && encodingId === 0) {
    return openTypeTextDecoder("mac").decode(bytes).trim();
  }
  return openTypeTextDecoder("latin1").decode(bytes).trim();
}

interface NamedString {
  readonly nameId: number;
  readonly platformId: number;
  readonly encodingId: number;
  readonly languageId: number;
  readonly value: string;
}

function nameScore(record: NamedString): number {
  const english =
    (record.platformId === PLATFORM_WINDOWS && record.languageId === 0x04_09) ||
    (record.platformId === PLATFORM_MACINTOSH && record.languageId === 0) ||
    (record.platformId === PLATFORM_UNICODE && record.languageId === 0);
  const platformRank =
    record.platformId === PLATFORM_WINDOWS ? 3 : record.platformId === PLATFORM_UNICODE ? 2 : 1;
  return (english ? 10 : 0) + platformRank;
}

function pickName(records: ReadonlyArray<NamedString>, nameId: number): string | undefined {
  const matches = records.filter((record) => record.nameId === nameId && record.value.length > 0);
  if (matches.length === 0) {
    return undefined;
  }
  return matches.toSorted((left, right) => nameScore(right) - nameScore(left))[0]?.value;
}

function nameRecords(bytes: Uint8Array): NamedString[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = readUint16(view, 2);
  const stringOffset = readUint16(view, 4);
  const records: NamedString[] = [];

  for (let index = 0; index < count; index += 1) {
    const entry = 6 + index * 12;
    const platformId = readUint16(view, entry);
    const encodingId = readUint16(view, entry + 2);
    const languageId = readUint16(view, entry + 4);
    const nameId = readUint16(view, entry + 6);
    const length = readUint16(view, entry + 8);
    const offset = stringOffset + readUint16(view, entry + 10);
    if (offset + length > bytes.byteLength) {
      throw new Error("OpenType name table string is truncated.");
    }
    const value = decodeNameBytes(platformId, encodingId, bytes.subarray(offset, offset + length));
    records.push({ nameId, platformId, encodingId, languageId, value });
  }
  return records;
}

function parseNameTable(bytes: Uint8Array): FontNameRecord {
  const records = nameRecords(bytes);
  const family = pickName(records, NAME_ID_TYPOGRAPHIC_FAMILY) ?? pickName(records, NAME_ID_FAMILY);
  const style = pickName(records, NAME_ID_TYPOGRAPHIC_STYLE) ?? pickName(records, NAME_ID_STYLE);
  const postscriptName = pickName(records, NAME_ID_POSTSCRIPT);
  if (family === undefined || style === undefined || postscriptName === undefined) {
    throw new Error("OpenType name table is missing family, style, or PostScript name.");
  }
  return { family, style, postscriptName };
}

function tableDirectory(
  bytes: Uint8Array,
  offset: number,
): Map<string, { offset: number; length: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = readUint16(view, offset + 4);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let index = 0; index < numTables; index += 1) {
    const entry = offset + 12 + index * 16;
    tables.set(tagAt(bytes, entry), {
      offset: readUint32(view, entry + 8),
      length: readUint32(view, entry + 12),
    });
  }
  return tables;
}

/** Offset of OS/2 fsSelection, whose bit 0 marks an italic face. */
const OS2_FS_SELECTION = 62;

/**
 * The names of the face whose table directory is `tables`. A variable font (one with an `fvar`
 * table) holds every instance, so its style is "Variable", or "Variable Italic" when OS/2 marks
 * it italic, instead of the name of its default instance. `os2Selection` reads OS/2 fsSelection.
 */
function faceNames(
  nameTable: Uint8Array,
  tables: ReadonlyMap<string, { offset: number; length: number }>,
  os2Selection: (offset: number) => number,
): FontNameRecord {
  const names = parseNameTable(nameTable);
  if (!tables.has("fvar")) {
    return names;
  }
  const os2 = tables.get("OS/2");
  const italic =
    os2 !== undefined &&
    os2.length >= OS2_FS_SELECTION + 2 &&
    (os2Selection(os2.offset + OS2_FS_SELECTION) & 1) === 1;
  return { ...names, style: italic ? "Variable Italic" : "Variable" };
}

function sfntNames(bytes: Uint8Array, sfntOffset: number): FontNameRecord {
  const tables = tableDirectory(bytes, sfntOffset);
  const name = tables.get("name");
  if (name === undefined) {
    throw new Error("Font is missing an OpenType name table.");
  }
  if (name.offset + name.length > bytes.byteLength) {
    throw new Error("OpenType name table is truncated.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return faceNames(bytes.subarray(name.offset, name.offset + name.length), tables, (offset) =>
    readUint16(view, offset),
  );
}

/** Where the first face's table directory starts: 0, or the first offset of a collection. */
function firstSfntOffset(bytes: Uint8Array): number {
  if (tagAt(bytes, 0) !== "ttcf") {
    return 0;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readUint32(view, 8) < 1) {
    throw new Error("TrueType Collection contains no fonts.");
  }
  return readUint32(view, 12);
}

const SFNT_TAGS = new Set(["OTTO", "true", "\0\u0001\0\0"]);

export function readFontNames(bytes: Uint8Array, sourcePath: string): FontNameRecord {
  if (bytes.byteLength < 12) {
    throw new Error(`Unable to read OpenType names from ${sourcePath}.`);
  }
  const tag = tagAt(bytes, 0);
  if (tag !== "ttcf" && !SFNT_TAGS.has(tag)) {
    throw new Error(`Unsupported font sfnt tag in ${sourcePath}.`);
  }
  try {
    return sfntNames(bytes, firstSfntOffset(bytes));
  } catch (error) {
    const detail = errorMessage(error);
    throw new Error(`Unable to read OpenType names from ${sourcePath}: ${detail}`, {
      cause: error,
    });
  }
}

/** Whether the font in `bytes` (the first face of a collection) is a variable font. */
export function isVariableFont(bytes: Uint8Array): boolean {
  return tableDirectory(bytes, firstSfntOffset(bytes)).has("fvar");
}

/**
 * The archive path of a variable font: its source file name, original casing kept, without the
 * axis tags in brackets, in its family's folder. `Inter[opsz,wght].ttf` of family Inter becomes
 * `fonts/inter/Inter.ttf`.
 */
export function variableArchivePath(
  family: string,
  relativePath: string,
  extension: FontExtension,
): string {
  const fileName = relativePath.split("/").at(-1) ?? relativePath;
  const stem = fileName
    .slice(0, -extension.length)
    .replaceAll(/\[[^\]]*\]/g, "")
    .replace(/[\s_-]+$/, "")
    .trim();
  if (stem.length === 0 || stem === "." || stem === "..") {
    throw new Error(`Unable to name variable font ${relativePath} from its file name.`);
  }
  return `fonts/${slugifyName(family)}/${stem}${extension}`;
}

/** `length` bytes of `file` from `position`; a shorter file is a truncated font. */
async function readAt(file: FileHandle, position: number, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  const { bytesRead } = await file.read(bytes, 0, length, position);
  if (bytesRead < length) {
    throw new Error("Truncated OpenType table.");
  }
  return bytes;
}

/**
 * PostScript names for a variable font's named instances, such as its Bold, from its `fvar` table.
 * An instance without a stored name gets one from the font's prefix for variations, or else its
 * family, and the instance's style, such as `Inter-Bold`. A static face of that style usually has
 * this name. macOS lists the instance under another one, `Inter-Regular_Bold`.
 */
function instanceNames(fvar: Uint8Array, records: ReadonlyArray<NamedString>): string[] {
  const view = new DataView(fvar.buffer, fvar.byteOffset, fvar.byteLength);
  const axisCount = readUint16(view, 8);
  const axisSize = readUint16(view, 10);
  const instanceCount = readUint16(view, 12);
  const instanceSize = readUint16(view, 14);
  const instances = readUint16(view, 4) + axisCount * axisSize;
  // A style name, flags and a coordinate on each axis; the PostScript name after them is optional.
  const postscriptOffset = 4 + axisCount * 4;
  const plain = (name: string | undefined) => name?.replaceAll(/[^A-Za-z0-9]/g, "") ?? "";
  const prefix = plain(
    pickName(records, NAME_ID_VARIATIONS_PREFIX) ??
      pickName(records, NAME_ID_TYPOGRAPHIC_FAMILY) ??
      pickName(records, NAME_ID_FAMILY),
  );
  return Array.from({ length: instanceCount }, (_, index) => {
    const instance = instances + index * instanceSize;
    const stored =
      instanceSize >= postscriptOffset + 2
        ? pickName(records, readUint16(view, instance + postscriptOffset))
        : undefined;
    return stored ?? `${prefix}-${plain(pickName(records, readUint16(view, instance)))}`;
  });
}

type FontTables = ReadonlyMap<string, { offset: number; length: number }>;

/**
 * What `read` makes of the font file at `path`, from only its header, table directory and name
 * table, and what else it reads itself: a few kilobytes instead of the whole file.
 */
async function withFontFile<A>(
  path: string,
  read: (nameTable: Uint8Array, tables: FontTables, file: FileHandle) => A | Promise<A>,
): Promise<A> {
  const file = await open(path, "r");
  try {
    const header = await readAt(file, 0, 12);
    const tag = tagAt(header, 0);
    let sfntOffset = 0;
    if (tag === "ttcf") {
      const collection = new DataView((await readAt(file, 8, 8)).buffer);
      if (readUint32(collection, 0) < 1) {
        throw new Error("TrueType Collection contains no fonts.");
      }
      sfntOffset = readUint32(collection, 4);
    } else if (!SFNT_TAGS.has(tag)) {
      throw new Error("Unsupported font sfnt tag.");
    }
    const sfnt = new DataView((await readAt(file, sfntOffset, 12)).buffer);
    const directory = await readAt(file, sfntOffset, 12 + readUint16(sfnt, 4) * 16);
    const tables = tableDirectory(directory, 0);
    const name = tables.get("name");
    if (name === undefined) {
      throw new Error("Font is missing an OpenType name table.");
    }
    return await read(await readAt(file, name.offset, name.length), tables, file);
  } catch (error) {
    throw new Error(`Unable to read OpenType names from ${path}: ${errorMessage(error)}`, {
      cause: error,
    });
  } finally {
    await file.close();
  }
}

/** The names in the font file at `path`, as `readFontNames` reads them. */
export const readFontFileNames = (path: string): Promise<FontNameRecord> =>
  withFontFile(path, async (nameTable, tables, file) => {
    const os2 = tables.get("OS/2");
    const selection =
      tables.has("fvar") && os2 !== undefined && os2.length >= OS2_FS_SELECTION + 2
        ? readUint16(new DataView((await readAt(file, os2.offset + OS2_FS_SELECTION, 2)).buffer), 0)
        : 0;
    return faceNames(nameTable, tables, () => selection);
  });

/**
 * The PostScript names of the static faces that the font file at `path` stands for: its own and,
 * for a variable font, one for each named instance.
 */
export const readPostscriptNames = (path: string): Promise<string[]> =>
  withFontFile(path, async (nameTable, tables, file) => {
    const { postscriptName } = parseNameTable(nameTable);
    const fvar = tables.get("fvar");
    return fvar === undefined
      ? [postscriptName]
      : [
          postscriptName,
          ...instanceNames(await readAt(file, fvar.offset, fvar.length), nameRecords(nameTable)),
        ];
  });
