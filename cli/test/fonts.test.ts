import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";

import { emptyFontArchive, packFontArchive, unpackFontArchive } from "@/fonts/archive";
import { configureEndpoint } from "@/fonts/configure";
import { inventoriesEqual, inventoryFromFaces, pullInventory } from "@/fonts/inventory";
import { normalizeR2Endpoint, parseR2Location, r2StoredBucket } from "@/fonts/keychain";
import {
  archivePathFor,
  keepNamePath,
  readFontFileNames,
  readFontNames,
  slugifyName,
} from "@/fonts/names";
import { collectIncomingFonts, planPublish, planRemove } from "@/fonts/plan";
import { parseFontgetList } from "@/fonts/public";
import { measureFonts } from "@/report/fonts";
import { quotedHash } from "@/sync/request";
import { chosenKeys, toggleFamily, visibleFaces, visiblePublicFonts } from "@/tui/fonts";
import { completeDirectory, typedDirectory } from "@/tui/paths";

function writeUint16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, false);
}

function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, false);
}

function encodeUtf16Be(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < value.length; index += 1) {
    view.setUint16(index * 2, value.charCodeAt(index), false);
  }
  return bytes;
}

interface NamedInstance {
  readonly style: string;
  readonly postscriptName?: string;
}

/** An `fvar` table with two axes, whose instances name themselves by name IDs from 300 on. */
function makeFvar(instances: ReadonlyArray<NamedInstance>) {
  const stored = instances.some((instance) => instance.postscriptName !== undefined);
  const instanceSize = 4 + 2 * 4 + (stored ? 2 : 0);
  const fvar = new Uint8Array(16 + 2 * 20 + instances.length * instanceSize);
  const view = new DataView(fvar.buffer);
  for (const [index, value] of [1, 0, 16, 2, 2, 20, instances.length, instanceSize].entries()) {
    writeUint16(view, index * 2, value);
  }
  for (const [index, instance] of instances.entries()) {
    const entry = 16 + 2 * 20 + index * instanceSize;
    writeUint16(view, entry, 300 + index * 2);
    if (stored) {
      const nameId = instance.postscriptName === undefined ? 0xffff : 301 + index * 2;
      writeUint16(view, entry + instanceSize - 2, nameId);
    }
  }
  return fvar;
}

/**
 * A minimal OpenType font with a name table. `variable` adds an `fvar` table and an OS/2 table
 * whose fsSelection marks the default instance italic or upright; a list names its instances.
 */
function makeOpenType(
  family: string,
  style: string,
  postscriptName: string,
  variable?: "upright" | "italic" | ReadonlyArray<NamedInstance>,
): Uint8Array {
  const instances = typeof variable === "object" ? variable : [];
  const names = [
    { id: 1, value: family },
    { id: 2, value: style },
    { id: 6, value: postscriptName },
    { id: 16, value: family },
    { id: 17, value: style },
    ...instances.flatMap((instance, index) => [
      { id: 300 + index * 2, value: instance.style },
      { id: 301 + index * 2, value: instance.postscriptName ?? "" },
    ]),
  ];
  const encoded = names.map((name) => encodeUtf16Be(name.value));
  const stringBytes = encoded.reduce((total, bytes) => total + bytes.byteLength, 0);
  const nameTable = new Uint8Array(6 + names.length * 12 + stringBytes);
  const nameView = new DataView(nameTable.buffer);
  writeUint16(nameView, 0, 0);
  writeUint16(nameView, 2, names.length);
  writeUint16(nameView, 4, 6 + names.length * 12);
  let stringOffset = 0;
  for (const [index, name] of names.entries()) {
    const bytes = encoded[index];
    if (bytes === undefined) {
      throw new Error("Missing encoded name.");
    }
    const entry = 6 + index * 12;
    writeUint16(nameView, entry, 3);
    writeUint16(nameView, entry + 2, 1);
    writeUint16(nameView, entry + 4, 0x0409);
    writeUint16(nameView, entry + 6, name.id);
    writeUint16(nameView, entry + 8, bytes.byteLength);
    writeUint16(nameView, entry + 10, stringOffset);
    nameTable.set(bytes, 6 + names.length * 12 + stringOffset);
    stringOffset += bytes.byteLength;
  }

  const tables = [{ tag: "name", bytes: nameTable }];
  if (variable !== undefined) {
    const os2 = new Uint8Array(78);
    writeUint16(new DataView(os2.buffer), 62, variable === "italic" ? 0b1 : 0b100_0000);
    tables.push({ tag: "OS/2", bytes: os2 }, { tag: "fvar", bytes: makeFvar(instances) });
  }
  const headerSize = 12 + 16 * tables.length;
  const font = new Uint8Array(
    headerSize + tables.reduce((total, table) => total + table.bytes.byteLength, 0),
  );
  const view = new DataView(font.buffer);
  font.set(new TextEncoder().encode("OTTO"), 0);
  writeUint16(view, 4, tables.length);
  let offset = headerSize;
  for (const [index, table] of tables.entries()) {
    const entry = 12 + index * 16;
    font.set(new TextEncoder().encode(table.tag), entry);
    writeUint32(view, entry + 8, offset);
    writeUint32(view, entry + 12, table.bytes.byteLength);
    font.set(table.bytes, offset);
    offset += table.bytes.byteLength;
  }
  return font;
}

describe("fonts helpers", () => {
  test("slugifies OpenType names into archive paths", () => {
    expect(slugifyName("IBM Plex Sans")).toBe("ibm-plex-sans");
    expect(archivePathFor("IBM Plex Sans", "SemiBold Italic", ".otf")).toBe(
      "fonts/ibm-plex-sans/ibm-plex-sans-semibold-italic.otf",
    );
    expect(keepNamePath("IBM Plex Sans/IBMPlexSans-Regular.OTF")).toBe(
      "fonts/ibm-plex-sans/ibmplexsans-regular.otf",
    );
  });

  test("normalizes R2 endpoints and Cloudflare account IDs", () => {
    expect(normalizeR2Endpoint("https://abc.r2.cloudflarestorage.com/")).toBe(
      "https://abc.r2.cloudflarestorage.com",
    );
    expect(normalizeR2Endpoint("0123456789abcdef0123456789abcdef")).toBe(
      "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    );
    expect(() => normalizeR2Endpoint("not a url")).toThrow("HTTPS URL");
    expect(() => normalizeR2Endpoint("http://example.r2.cloudflarestorage.com")).toThrow("HTTPS");
    expect(() => normalizeR2Endpoint("https://abc.r2.cloudflarestorage.com/fonts")).toThrow(
      "includes a bucket",
    );
  });

  test("splits a single-bucket R2 URL into a bare endpoint and bucket", () => {
    const endpoint = "https://cb3d0c5cb46f4e801b0b7f4cc3fc78d3.r2.cloudflarestorage.com";
    expect(parseR2Location(`${endpoint}/outfitting-private-fonts`)).toEqual({
      endpoint,
      bucket: "outfitting-private-fonts",
    });
    expect(parseR2Location(`${endpoint}/outfitting-private-fonts/`)).toEqual({
      endpoint,
      bucket: "outfitting-private-fonts",
    });
    expect(parseR2Location(`${endpoint}/`)).toEqual({ endpoint });
    expect(() => parseR2Location(`${endpoint}/fonts/releases`)).toThrow("at most one bucket");
    expect(() => parseR2Location(`${endpoint}/fonts?x-id=1`)).toThrow("query");
    expect(() => parseR2Location(`${endpoint}/Private_Fonts`)).toThrow("not a valid R2 bucket");
  });

  test("configure-endpoint stores a bucket URL as separate entries and clears it for a bare endpoint", async () => {
    const entries = new Map<string, string>();
    const key = ({ service, name }: { service: string; name: string }) => `${service}/${name}`;
    vi.stubGlobal("Bun", {
      secrets: {
        get: async (options: { service: string; name: string }) =>
          entries.get(key(options)) ?? null,
        set: async (options: { service: string; name: string; value: string }) => {
          entries.set(key(options), options.value);
        },
        delete: async (options: { service: string; name: string }) => entries.delete(key(options)),
      },
    });
    vi.stubEnv("AMP_ORB", undefined);
    try {
      const endpoint = "https://cb3d0c5cb46f4e801b0b7f4cc3fc78d3.r2.cloudflarestorage.com";
      await Effect.runPromise(configureEndpoint(`${endpoint}/outfitting-private-fonts`));
      expect([...entries.values()].sort()).toEqual([endpoint, "outfitting-private-fonts"]);
      expect(await Effect.runPromise(r2StoredBucket)).toBe("outfitting-private-fonts");

      await Effect.runPromise(configureEndpoint("0123456789abcdef0123456789abcdef"));
      expect([...entries.values()]).toEqual([
        "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      ]);
      expect(await Effect.runPromise(r2StoredBucket)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  test("accepts strong and weak SHA-256 ETags", () => {
    const hash = "a".repeat(64);
    expect(quotedHash(`"${hash}"`)).toBe(hash);
    expect(quotedHash(`W/"${hash.toUpperCase()}"`)).toBe(hash);
    expect(quotedHash(`W/"not-a-hash"`)).toBeUndefined();
  });

  test("compares private-fonts inventories by archive hash and faces", () => {
    const hash = "a".repeat(64);
    const faces = [
      {
        family: "IBM Plex Sans",
        style: "Regular",
        postscriptName: "IBMPlexSans-Regular",
        path: "fonts/ibm-plex-sans/ibm-plex-sans-regular.otf",
      },
    ];
    const left = inventoryFromFaces(faces, hash, 12);
    const right = inventoryFromFaces(faces, hash, 12);
    expect(inventoriesEqual(left, right)).toBe(true);
    expect(inventoriesEqual(left, inventoryFromFaces(faces, "b".repeat(64), 12))).toBe(false);
    expect(
      inventoriesEqual(
        left,
        inventoryFromFaces(
          [{ ...faces[0]!, style: "Bold", postscriptName: "IBMPlexSans-Bold" }],
          hash,
          12,
        ),
      ),
    ).toBe(false);
  });

  test("reads family, style, and PostScript names from an OpenType name table", () => {
    const bytes = makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular");
    expect(readFontNames(bytes, "regular.otf")).toEqual({
      family: "IBM Plex Sans",
      style: "Regular",
      postscriptName: "IBMPlexSans-Regular",
    });
  });

  test("packs a deterministic gzip tar that unpacks under fonts/", async () => {
    const bytes = makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular");
    const path = "fonts/ibm-plex-sans/ibm-plex-sans-regular.otf";
    const packed = await packFontArchive([{ path, bytes }]);

    const unpacked = await unpackFontArchive(packed);
    expect(unpacked.files).toHaveLength(1);
    expect(unpacked.files[0]?.path).toBe(path);
    expect(unpacked.faces[0]?.postscriptName).toBe("IBMPlexSans-Regular");
  });

  test("rejects unsafe archive paths", async () => {
    await expect(
      packFontArchive([
        { path: "../escape.otf", bytes: makeOpenType("A", "Regular", "A-Regular") },
      ]),
    ).rejects.toThrow("outside fonts/");
  });

  test("plans a new version of an archive face as a replacement, even in another format", () => {
    const regular = makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular");
    const bold = makeOpenType("IBM Plex Sans", "Bold", "IBMPlexSans-Bold");
    const options = { keepNames: false, allowSystemNames: false };
    const first = planPublish(
      emptyFontArchive(),
      [{ sourcePath: "regular.otf", relativePath: "regular.otf", bytes: regular }],
      options,
    );
    expect(first.faces[0]?.change).toBe("added");
    const archive = { files: first.files, faces: first.faces };

    const same = planPublish(
      archive,
      [{ sourcePath: "regular.otf", relativePath: "regular.otf", bytes: regular }],
      options,
    );
    expect(same.faces.map((face) => face.change)).toEqual(["unchanged"]);

    const newer = new Uint8Array([...regular, 0]);
    const sameFormat = planPublish(
      archive,
      [{ sourcePath: "regular.otf", relativePath: "regular.otf", bytes: newer }],
      options,
    );
    expect(sameFormat.faces.map((face) => face.change)).toEqual(["replaced"]);
    expect(sameFormat.files.map((file) => file.bytes)).toEqual([newer]);

    // The archive path follows the extension, so the old .otf must leave the archive.
    const otherFormat = planPublish(
      archive,
      [{ sourcePath: "regular.ttf", relativePath: "regular.ttf", bytes: newer }],
      options,
    );
    expect(otherFormat.faces.map((face) => [face.path, face.change])).toEqual([
      ["fonts/ibm-plex-sans/ibm-plex-sans-regular.otf", "removed"],
      ["fonts/ibm-plex-sans/ibm-plex-sans-regular.ttf", "replaced"],
    ]);
    expect(otherFormat.files.map((file) => file.path)).toEqual([
      "fonts/ibm-plex-sans/ibm-plex-sans-regular.ttf",
    ]);

    const added = planPublish(
      { files: first.files, faces: first.faces },
      [{ sourcePath: "bold.otf", relativePath: "bold.otf", bytes: bold }],
      { keepNames: false, allowSystemNames: false },
    );
    expect(added.faces.map((face) => face.change).sort()).toEqual(["added", "unchanged"]);
  });

  test("names a variable font Variable after its file name without axis tags", async () => {
    const options = { keepNames: false, allowSystemNames: false };
    // Each file names its default instance, which says nothing of the weights it holds.
    const upright = makeOpenType("Inter", "Thin", "Inter-Thin", "upright");
    const italic = makeOpenType("Inter", "Thin Italic", "Inter-ThinItalic", "italic");
    const fonts = [
      { sourcePath: "a", relativePath: "Inter/Inter[opsz,wght].ttf", bytes: upright },
      { sourcePath: "b", relativePath: "Inter/Inter-Italic[opsz,wght].ttf", bytes: italic },
    ];
    const plan = planPublish(emptyFontArchive(), fonts, options);
    expect(plan.faces.map((face) => [face.path, face.style])).toEqual([
      ["fonts/inter/Inter-Italic.ttf", "Variable Italic"],
      ["fonts/inter/Inter.ttf", "Variable"],
    ]);

    // The archive reads the same names back, so publishing again changes nothing.
    const archive = await unpackFontArchive(await packFontArchive(plan.files));
    const again = planPublish(archive, fonts, options);
    expect(again.faces.map((face) => face.change)).toEqual(["unchanged", "unchanged"]);

    const directory = await mkdtemp(join(tmpdir(), "variable-font-"));
    await writeFile(join(directory, "italic.ttf"), italic);
    expect((await readFontFileNames(join(directory, "italic.ttf"))).style).toBe("Variable Italic");
  });

  test("skips a variable font whose PostScript name a static face has, in the folder or archive", () => {
    const options = { keepNames: false, allowSystemNames: false };
    // Vendors name the variable font's default instance like the static Regular.
    const variable = makeOpenType("Paper Mono", "Regular", "PaperMono-Regular", "upright");
    const regular = makeOpenType("Paper Mono", "Regular", "PaperMono-Regular");
    const bold = makeOpenType("Paper Mono", "Bold", "PaperMono-Bold");
    const font = (relativePath: string, bytes: Uint8Array) => ({
      sourcePath: relativePath,
      relativePath,
      bytes,
    });

    const plan = planPublish(
      emptyFontArchive(),
      [
        font("variable/PaperMono[wght].ttf", variable),
        font("otf/PaperMono-Regular.otf", regular),
        font("otf/PaperMono-Bold.otf", bold),
      ],
      options,
    );
    expect(plan.files.map((file) => file.path)).toEqual([
      "fonts/paper-mono/paper-mono-bold.otf",
      "fonts/paper-mono/paper-mono-regular.otf",
    ]);
    expect(plan.skippedVariables).toEqual([
      { skipped: "variable/PaperMono[wght].ttf", kept: "otf/PaperMono-Regular.otf" },
    ]);

    // Alone, it would match the archived static Regular by PostScript name and replace it.
    const later = planPublish(
      { files: plan.files, faces: plan.faces },
      [font("PaperMono[wght].ttf", variable)],
      options,
    );
    expect(later.faces.map((face) => face.change)).toEqual(["unchanged", "unchanged"]);
    expect(later.skippedVariables).toEqual([
      { skipped: "PaperMono[wght].ttf", kept: "fonts/paper-mono/paper-mono-regular.otf" },
    ]);
  });

  test("keeps the OTF of a face a folder also ships as TTF, and refuses real conflicts", () => {
    const options = { keepNames: false, allowSystemNames: false };
    const font = (relativePath: string, bytes: Uint8Array) => ({
      sourcePath: relativePath,
      relativePath,
      bytes,
    });
    const regular = makeOpenType("Acme Sans", "Regular", "AcmeSans-Regular");
    // The TTF comes first, so a keep-the-first rule would pick the wrong one.
    const plan = planPublish(
      emptyFontArchive(),
      [
        font("TTF/AcmeSans-Regular.ttf", new Uint8Array([...regular, 1])),
        font("OTF/AcmeSans-Regular.otf", regular),
        font("OTF/copy/AcmeSans-Regular.otf", regular),
      ],
      options,
    );
    expect(plan.files.map((file) => file.path)).toEqual(["fonts/acme-sans/acme-sans-regular.otf"]);
    expect(plan.files[0]?.bytes).toEqual(regular);
    expect(plan.duplicates).toEqual([
      { skipped: "OTF/copy/AcmeSans-Regular.otf", kept: "OTF/AcmeSans-Regular.otf" },
      { skipped: "TTF/AcmeSans-Regular.ttf", kept: "OTF/AcmeSans-Regular.otf" },
    ]);

    // Two different files in one format: the folder holds two versions, and neither is chosen.
    expect(() =>
      planPublish(
        emptyFontArchive(),
        [font("a/r.otf", regular), font("b/r.otf", new Uint8Array([...regular, 1]))],
        options,
      ),
    ).toThrow("collide");
    // One PostScript name on two different faces is a conflict, not a duplicate.
    expect(() =>
      planPublish(
        emptyFontArchive(),
        [
          font("r.otf", regular),
          font("r.ttf", makeOpenType("Acme Serif", "Regular", "AcmeSans-Regular")),
        ],
        options,
      ),
    ).toThrow("collide on PostScript name");
  });

  test("refuses reserved system families unless allow-system-names is set", () => {
    const helvetica = makeOpenType("Helvetica", "Regular", "Helvetica-Regular");
    expect(() =>
      planPublish(
        emptyFontArchive(),
        [{ sourcePath: "helvetica.ttf", relativePath: "helvetica.ttf", bytes: helvetica }],
        { keepNames: false, allowSystemNames: false },
      ),
    ).toThrow("reserved system family");
    expect(
      planPublish(
        emptyFontArchive(),
        [{ sourcePath: "helvetica.ttf", relativePath: "helvetica.ttf", bytes: helvetica }],
        { keepNames: false, allowSystemNames: true },
      ).faces,
    ).toHaveLength(1);
  });

  test("removes a family and leaves remaining faces", () => {
    const regular = makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular");
    const dank = makeOpenType("Dank Mono", "Italic", "DankMono-Italic");
    const published = planPublish(
      emptyFontArchive(),
      [
        { sourcePath: "regular.otf", relativePath: "regular.otf", bytes: regular },
        { sourcePath: "dank.otf", relativePath: "dank.otf", bytes: dank },
      ],
      { keepNames: false, allowSystemNames: false },
    );
    const removed = planRemove(
      { files: published.files, faces: published.faces },
      ["ibm-plex-sans"],
      true,
    );
    expect(removed.files).toHaveLength(1);
    expect(removed.faces.find((face) => face.family === "IBM Plex Sans")?.change).toBe("removed");
    expect(removed.faces.find((face) => face.family === "Dank Mono")?.change).toBe("unchanged");
  });

  test("a family slug requires --family; a face name removes only that style", () => {
    const published = planPublish(
      emptyFontArchive(),
      [
        {
          sourcePath: "regular.otf",
          relativePath: "regular.otf",
          bytes: makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular"),
        },
        {
          sourcePath: "bold.otf",
          relativePath: "bold.otf",
          bytes: makeOpenType("IBM Plex Sans", "Bold", "IBMPlexSans-Bold"),
        },
        {
          sourcePath: "dank.otf",
          relativePath: "dank.otf",
          bytes: makeOpenType("Dank Mono", "Italic", "DankMono-Italic"),
        },
      ],
      { keepNames: false, allowSystemNames: false },
    );
    const archive = { files: published.files, faces: published.faces };
    expect(() => planRemove(archive, ["ibm-plex-sans"], false)).toThrow("No matching fonts");
    const single = planRemove(archive, ["IBMPlexSans-Regular"], false);
    expect(
      single.faces.filter((face) => face.change === "removed").map((face) => face.style),
    ).toEqual(["Regular"]);
    const family = planRemove(archive, ["ibm-plex-sans"], true);
    expect(
      family.faces
        .filter((face) => face.change === "removed")
        .map((face) => face.style)
        .sort(),
    ).toEqual(["Bold", "Regular"]);
  });

  test("skips licenses and hidden files when collecting a source directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "outfitting-fonts-"));
    await writeFile(join(directory, "LICENSE"), "not a font");
    await writeFile(
      join(directory, ".hidden.otf"),
      makeOpenType("Hidden", "Regular", "Hidden-Regular"),
    );
    await writeFile(
      join(directory, "regular.otf"),
      makeOpenType("IBM Plex Sans", "Regular", "IBMPlexSans-Regular"),
    );
    await mkdir(join(directory, "Web"));
    await writeFile(join(directory, "Web", "regular.woff2"), "web font");
    const incoming = await collectIncomingFonts([directory]);
    expect(incoming.fonts.map((font) => font.relativePath)).toEqual(["regular.otf"]);
    expect(incoming.skipped.toSorted()).toEqual(["LICENSE", "Web/regular.woff2"]);

    const zipOnly = await mkdtemp(join(tmpdir(), "outfitting-fonts-"));
    await writeFile(join(zipOnly, "AcmeSans.zip"), "zip");
    await expect(collectIncomingFonts([zipOnly])).rejects.toThrow("It holds 1 .zip.");

    // Fonts picked one by one arrive as files, named by their file name, beside whole folders.
    const picked = await collectIncomingFonts([join(directory, "regular.otf"), zipOnly]);
    expect(picked.fonts.map((font) => [font.relativePath, font.sourcePath])).toEqual([
      ["regular.otf", join(directory, "regular.otf")],
    ]);
    expect(picked.skipped).toEqual(["AcmeSans.zip"]);
  });

  test("reads a folder dragged into the publish prompt", () => {
    expect(typedDirectory(String.raw` /Users/me/My\ Fonts\ \(new\) `, false)).toBe(
      "/Users/me/My Fonts (new)",
    );
    expect(typedDirectory("'/Users/me/My Fonts'", false)).toBe("/Users/me/My Fonts");
    expect(typedDirectory(String.raw`"C:\Users\me\My Fonts"`, true)).toBe(
      String.raw`C:\Users\me\My Fonts`,
    );
    expect(typedDirectory(String.raw`C:\Users\me\Fonts`, true)).toBe(String.raw`C:\Users\me\Fonts`);
    expect(typedDirectory("~/fonts", false)).toBe(join(homedir(), "fonts"));
    expect(typedDirectory("'/Users/me/My Fo", false)).toBe("/Users/me/My Fo");
  });

  test("completes folders in the publish prompt as a shell's tab does", async () => {
    const root = await mkdtemp(join(tmpdir(), "complete-"));
    for (const folder of ["Paper Mono", "Paper-Mono-v1", "Roslindale", ".cache"]) {
      await mkdir(join(root, folder));
    }
    await writeFile(join(root, "Papers.txt"), "");
    // Several matches extend to their common start.
    expect(await completeDirectory(`${root}/Pap`, false)).toEqual({
      value: `${root}/Paper`,
      folders: ["Paper Mono", "Paper-Mono-v1"],
    });
    // Linux file names differ by case, so only there does case decide a match.
    expect((await completeDirectory(`${root}/roslin`, false)).value).toBe(
      process.platform === "linux" ? `${root}/roslin` : `${root}/Roslindale/`,
    );
    // A dragged, escaped path completes like a typed one; files never match.
    expect(await completeDirectory(String.raw`${root}/Paper\ M`, false)).toEqual({
      value: `${root}/Paper Mono/`,
      folders: ["Paper Mono"],
    });
    expect((await completeDirectory(`'${root}/Paper M`, false)).value).toBe(`${root}/Paper Mono/`);
    expect(await completeDirectory("'", false)).toEqual(await completeDirectory("", false));
    // A trailing separator lists every visible folder; a dot opts into hidden ones.
    expect((await completeDirectory(`${root}/`, false)).folders).toEqual([
      "Paper Mono",
      "Paper-Mono-v1",
      "Roslindale",
    ]);
    expect((await completeDirectory(`${root}/.`, false)).value).toBe(`${root}/.cache/`);
    expect(await completeDirectory(`${root}/zzz`, false)).toEqual({
      value: `${root}/zzz`,
      folders: [],
    });
  });

  // Windows allows no backslash in a name.
  test.skipIf(process.platform === "win32")(
    "completes a folder with a backslash in its name to a path the prompt accepts",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "complete-"));
      const folder = join(root, String.raw`Odd\Name`);
      await mkdir(join(folder, "inner"), { recursive: true });
      const { value } = await completeDirectory(`${root}/Odd`, false);
      expect(typedDirectory(value, false)).toBe(`${folder}/`);
      expect(typedDirectory((await completeDirectory(value, false)).value, false)).toBe(
        `${folder}/inner/`,
      );
    },
  );
});

describe("fonts screen", () => {
  const face = (family: string, style: string) => ({
    family,
    style,
    postscriptName: `${family.replaceAll(" ", "")}-${style}`,
    path: `fonts/${slugifyName(family)}/${slugifyName(family)}-${slugifyName(style)}.otf`,
  });
  const plexRegular = face("IBM Plex Sans", "Regular");
  const plexBold = face("IBM Plex Sans", "Bold");
  const inter = face("Inter", "Regular");
  const faces = [plexRegular, plexBold, inter];

  test("removes every marked face, including ones the filter hides, else the face under the cursor", () => {
    const shown = visibleFaces(faces, "inter");
    expect(shown).toEqual([inter]);
    // The cursor sits on Inter, but the marked Plex faces are what the user chose.
    expect(chosenKeys(new Set([plexBold.path, plexRegular.path]), shown[0]?.path)).toEqual([
      plexBold.path,
      plexRegular.path,
    ]);
    expect(chosenKeys(new Set(), shown[0]?.path)).toEqual([inter.path]);
    expect(chosenKeys(new Set(), undefined)).toEqual([]);
  });

  test("shows installed or missing faces by PostScript name, and everything when unchecked", () => {
    // Installers wrote other file names, so only the PostScript name says a face is installed.
    const installed = new Set([plexBold.postscriptName, "Unrelated-Regular"]);
    expect(visibleFaces(faces, "", "installed", installed)).toEqual([plexBold]);
    expect(visibleFaces(faces, "", "missing", installed)).toEqual([plexRegular, inter]);
    expect(visibleFaces(faces, "plex", "missing", installed)).toEqual([plexRegular]);
    expect(visibleFaces(faces, "", "missing", undefined)).toEqual(faces);
  });

  test("reads a fontget list as the post-install scripts do", () => {
    expect(
      parseFontgetList(
        "# public fonts\r\n google.inter \n\nnerd.blex-mono\n#nerd.old\ngoogle.inter\n",
      ),
    ).toEqual(["google.inter", "nerd.blex-mono"]);
  });

  test("shows public fonts by FontGet ID, finding installed ones by family name too", () => {
    const ids = ["google.inter", "nerd.blex-mono", "google.zilla-slab"];
    const installed = new Map([["nerd.blex-mono", ["BlexMono Nerd Font"]]]);
    expect(visiblePublicFonts(ids, "", "missing", installed)).toEqual([
      "google.inter",
      "google.zilla-slab",
    ]);
    expect(visiblePublicFonts(ids, "", "installed", installed)).toEqual(["nerd.blex-mono"]);
    // The family name is only known once FontGet reports the font installed.
    expect(visiblePublicFonts(ids, "blexmono", "all", installed)).toEqual(["nerd.blex-mono"]);
    expect(visiblePublicFonts(ids, "", "missing", undefined)).toEqual(ids);
  });

  test("toggles a whole family, completing a partial mark before clearing it", () => {
    const partial = toggleFamily(faces, new Set([plexBold.path]), plexBold);
    expect([...partial].toSorted()).toEqual([plexBold.path, plexRegular.path].toSorted());
    expect([...toggleFamily(faces, partial, plexRegular)]).toEqual([]);
  });
});

describe("pullInventory", () => {
  test("treats only a missing remote inventory as absent", async () => {
    vi.stubEnv("OUTFITTING_SYNC_URL", "https://lockfiles.example/api");
    vi.stubEnv("OUTFITTING_SYNC_TOKEN", "token");
    const statuses = [404, 500];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "nope" },
          { status: statuses.shift(), headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    try {
      await expect(Effect.runPromise(pullInventory)).resolves.toBeUndefined();
      await expect(Effect.runPromise(pullInventory)).rejects.toThrow("Worker returned 500");
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("report fonts section", () => {
  test("names installed fonts at any depth, skipping hidden folders and counting unreadable files", async () => {
    const shared = await mkdtemp(join(tmpdir(), "outfitting-fonts-shared-"));
    const user = await mkdtemp(join(tmpdir(), "outfitting-fonts-user-"));
    // An older installer put fonts flat in /Library/Fonts; the current one adds a family folder.
    await writeFile(
      join(shared, "acrosmyth.otf"),
      makeOpenType("Acrosmyth", "Regular", "Acrosmyth"),
    );
    await mkdir(join(shared, "inter"));
    await writeFile(
      join(shared, "inter", "inter-bold.otf"),
      makeOpenType("Inter", "Bold", "Inter-Bold"),
    );
    await mkdir(join(shared, ".quarantine"));
    await writeFile(
      join(shared, ".quarantine", "helvetica.otf"),
      makeOpenType("Helvetica", "Regular", "Helvetica"),
    );
    await writeFile(join(user, "broken.ttf"), new Uint8Array(8));
    await writeFile(join(user, "notes.txt"), "not a font");
    const context = { platform: "macos", refresh: false, publish: false } as Parameters<
      typeof measureFonts
    >[0];

    expect(await measureFonts(context, [shared, user, join(user, "missing")])).toEqual({
      directories: [shared, user, join(user, "missing")],
      postscript_names: ["Acrosmyth", "Inter-Bold"],
      unreadable: 1,
    });
    expect(await measureFonts({ ...context, platform: "linux" }, [shared])).toBeUndefined();
  });

  test("counts a variable font as every style it names, whether or not it stores their names", async () => {
    const directory = await mkdtemp(join(tmpdir(), "outfitting-fonts-variable-"));
    await writeFile(
      join(directory, "PaperMono[wght].ttf"),
      makeOpenType("Paper Mono", "Regular", "PaperMono-Regular", [
        { style: "Regular", postscriptName: "PaperMono-Regular" },
        { style: "Extra Bold", postscriptName: "PaperMono-ExtraBold" },
        { style: "Semi Bold" },
      ]),
    );
    await writeFile(
      join(directory, "InterDisplay[opsz,wght].ttf"),
      makeOpenType("Inter Display", "Regular", "InterDisplay-Regular", [
        { style: "Extra Bold Italic" },
      ]),
    );
    const context = { platform: "macos", refresh: false, publish: false } as Parameters<
      typeof measureFonts
    >[0];
    expect(await measureFonts(context, [directory])).toEqual({
      directories: [directory],
      postscript_names: [
        "InterDisplay-ExtraBoldItalic",
        "InterDisplay-Regular",
        "PaperMono-ExtraBold",
        "PaperMono-Regular",
        "PaperMono-SemiBold",
      ],
      unreadable: 0,
    });
  });
});
