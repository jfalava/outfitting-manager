import { randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { FINGERPRINT_PATTERN } from "@outfitting/contract";

import { isNotFound } from "@/errors";
import { envValue } from "@/secrets";

/**
 * Where this machine keeps the random ID it sends with every Worker write. It lives in state,
 * not config.toml, which Home Manager owns on some machines.
 */
export function fingerprintPath(home = homedir()): string {
  const stateHome = envValue("XDG_STATE_HOME") ?? join(home, ".local", "state");
  return join(stateHome, "outfitting", "fingerprint");
}

async function readFingerprint(path: string): Promise<string | undefined> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
  const fingerprint = contents.trim();
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new Error(
      `${path} does not hold a machine fingerprint. Delete it, then push with --take-over.`,
    );
  }
  return fingerprint;
}

function alreadyExists(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}

/**
 * This machine's fingerprint, created on first use. Concurrent first uses agree: each writes a
 * candidate and links it into place, and only the first link wins.
 */
export async function machineFingerprint(path = fingerprintPath()): Promise<string> {
  const existing = await readFingerprint(path);
  if (existing !== undefined) {
    return existing;
  }
  await mkdir(dirname(path), { recursive: true });
  const candidate = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(candidate, `${randomBytes(16).toString("hex")}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await link(candidate, path).catch((error: unknown) => {
      if (!alreadyExists(error)) {
        throw error;
      }
    });
  } finally {
    await rm(candidate, { force: true });
  }
  const created = await readFingerprint(path);
  if (created === undefined) {
    throw new Error(`Could not create the machine fingerprint at ${path}.`);
  }
  return created;
}
