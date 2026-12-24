import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { loadConfig } from "@/config/load";
import { configuredProfile } from "@/config/profile";
import { resolveOutfittingRepo } from "@/config/repo";
import { toError, tryPromise } from "@/effect";
import type { CliFailure } from "@/errors";
import { runCommand } from "@/process/run";
import { selectMacosByorProfile } from "@/source/contract";

/**
 * FontGet IDs in a fontget list, read as the post-install scripts read it: one ID per line,
 * trimmed, skipping blank lines and `#` comments. A repeated ID counts once.
 */
export function parseFontgetList(text: string): string[] {
  const ids = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  return [...new Set(ids)];
}

export interface FontgetList {
  /** The list's path in the source, as config.toml declares it. */
  readonly manifest: string;
  readonly ids: ReadonlyArray<string>;
}

/**
 * The fontget list this machine's source declares: the selected macOS profile's
 * `fonts.manifest`, or `[windows].fonts.manifest`. Reads the local source cache; never fetches.
 */
export async function declaredFontgetList(
  platform: "macos" | "windows",
): Promise<FontgetList | undefined> {
  const config = await loadConfig();
  const repo = await resolveOutfittingRepo({ config, platform });
  const manifest =
    platform === "macos"
      ? selectMacosByorProfile(repo.contract, configuredProfile(config, "macos", undefined)).macos
          .fonts?.manifest
      : repo.contract.windows?.fonts?.manifest;
  if (manifest === undefined) {
    return undefined;
  }
  const text = await readFile(join(repo.root, manifest), "utf8");
  return { manifest, ids: parseFontgetList(text) };
}

const FontgetExport = Schema.Struct({
  fonts: Schema.Array(
    Schema.Struct({ font_id: Schema.String, family_names: Schema.Array(Schema.String) }),
  ),
});
const decodeExport = Schema.decodeUnknownSync(FontgetExport);

async function exportedFonts(fontget: string, directory: string, signal: AbortSignal) {
  const file = join(directory, "fonts.json");
  const result = await runCommand(fontget, ["export", "--output", file, "--force"], {
    inherit: false,
    signal,
    // After an export, fontget asks on the terminal whether to install an update it found, and has
    // no option to skip that. Without a terminal it logs that it could not ask, and exits.
    detached: true,
  });
  if (result.code !== 0) {
    throw new Error(`fontget export exited with ${result.code}: ${result.stderr.trim()}`);
  }
  const exported = decodeExport(JSON.parse(await readFile(file, "utf8")));
  return new Map<string, ReadonlyArray<string>>(
    exported.fonts.map((font) => [font.font_id, font.family_names]),
  );
}

/**
 * The fonts FontGet finds installed, by FontGet ID, with their family names; undefined when
 * fontget is not on PATH. `fontget export` lists every installed font that matches its catalog,
 * whoever installed it. FontGet exits 0 on some failures, so a missing export file is an error.
 * Interrupting it stops fontget and waits until the export is deleted.
 */
export const installedFontgetFonts = Effect.suspend(() => {
  const fontget = Bun.which("fontget");
  if (fontget === null) {
    return Effect.undefined;
  }
  return Effect.acquireUseRelease(
    tryPromise(() => mkdtemp(join(tmpdir(), "outfitting-fontget-"))),
    (directory) =>
      Effect.callback<Map<string, ReadonlyArray<string>>, CliFailure>((resume, signal) => {
        const settled = exportedFonts(fontget, directory, signal).then(
          (fonts) => resume(Effect.succeed(fonts)),
          (error: unknown) => resume(Effect.fail(toError(error))),
        );
        // An interrupted tryPromise would not wait for this, and Windows deletes no file that
        // fontget still has open.
        return Effect.promise(() => settled);
      }),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );
});
