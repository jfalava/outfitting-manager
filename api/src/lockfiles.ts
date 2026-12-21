import { SHA256_HEX_PATTERN } from "@outfitting/contract";

export interface HeadRow {
  hash: string;
}

interface LockfileIdRow {
  id: number;
}

interface PromotionInput {
  content: ArrayBuffer;
  hash: string;
  /** The current hash, as read when the push was admitted. */
  head: string | null;
  kind: string;
  machine: string;
  parentHash?: string;
  size: number;
}

type PromotionResult = { status: "ok" } | { currentHash: string | null; status: "stale" };

type DeleteLockfileResult = "current" | "deleted" | "not-found";

export const SHA256_PATTERN = SHA256_HEX_PATTERN;

const PROMOTE_HISTORY_SQL = `INSERT INTO lockfile_promotions
  (machine, kind, hash, parent_hash)
SELECT ?, ?, ?, ?
WHERE ? IS NULL OR EXISTS (
  SELECT 1 FROM lockfile_heads
  WHERE machine = ? AND kind = ? AND hash = ?
)`;

const ADVANCE_HEAD_SQL = `INSERT INTO lockfile_heads (machine, kind, hash)
SELECT ?, ?, ?
WHERE ? IS NULL OR EXISTS (
  SELECT 1 FROM lockfile_heads
  WHERE machine = ? AND kind = ? AND hash = ?
)
ON CONFLICT (machine, kind) DO UPDATE SET
  hash = excluded.hash,
  updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

const DELETE_PROMOTIONS_SQL = `DELETE FROM lockfile_promotions
WHERE machine = ? AND kind = ? AND hash = ?
  AND NOT EXISTS (
    SELECT 1
      FROM lockfile_heads
     WHERE machine = ? AND kind = ? AND hash = ?
  )`;

const DELETE_LOCKFILE_SQL = `DELETE FROM lockfiles
WHERE machine = ? AND kind = ? AND hash = ?
  AND NOT EXISTS (
    SELECT 1
      FROM lockfile_heads
     WHERE machine = ? AND kind = ? AND hash = ?
  )`;

export function lockfileKey(machine: string, kind: string, hash: string): string {
  return `lockfile:${machine}:${kind}:${hash}`;
}

export async function sha256(content: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", content);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function parseIfMatch(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  const match = /^"([0-9a-f]{64})"$/.exec(value.trim());
  if (!match) {
    throw new Error("If-Match must contain one quoted lowercase SHA-256 hash.");
  }

  return match[1];
}

export function selectHead(env: Env, machine: string, kind: string): D1PreparedStatement {
  return env.DB.prepare("SELECT hash FROM lockfile_heads WHERE machine = ? AND kind = ?").bind(
    machine,
    kind,
  );
}

/** The hash `selectHead` read, or null when there is no current version. */
export function headHash(read: D1Result<HeadRow> | undefined): string | null {
  return read?.results[0]?.hash ?? null;
}

export async function storeAndPromote(
  env: Env,
  { content, hash, head, kind, machine, parentHash, size }: PromotionInput,
): Promise<PromotionResult> {
  if (head === hash) {
    return { status: "ok" };
  }

  await env.LOCKFILES.put(lockfileKey(machine, kind, hash), content);
  const parent = parentHash ?? null;
  const results = await env.DB.batch<HeadRow>([
    env.DB.prepare(
      `INSERT OR IGNORE INTO lockfiles (machine, kind, hash, size)
       SELECT ?, ?, ?, ?
       WHERE ? IS NULL OR EXISTS (
         SELECT 1 FROM lockfile_heads
         WHERE machine = ? AND kind = ? AND hash = ?
       )`,
    ).bind(machine, kind, hash, size, parent, machine, kind, parent),
    env.DB.prepare(PROMOTE_HISTORY_SQL).bind(
      machine,
      kind,
      hash,
      parent,
      parent,
      machine,
      kind,
      parent,
    ),
    env.DB.prepare(ADVANCE_HEAD_SQL).bind(machine, kind, hash, parent, machine, kind, parent),
    selectHead(env, machine, kind),
  ]);
  // The head is this hash when the batch promoted it, or when another push already had.
  const latestHash = headHash(results.at(-1));
  return latestHash === hash ? { status: "ok" } : { currentHash: latestHash, status: "stale" };
}

export async function deleteLockfileVersion(
  env: Env,
  machine: string,
  kind: string,
  hash: string,
): Promise<DeleteLockfileResult> {
  const existing = await env.DB.prepare(
    `SELECT id
       FROM lockfiles
      WHERE machine = ? AND kind = ? AND hash = ?`,
  )
    .bind(machine, kind, hash)
    .first<LockfileIdRow>();
  if (!existing) {
    return "not-found";
  }

  const results = await env.DB.batch([
    env.DB.prepare(DELETE_PROMOTIONS_SQL).bind(machine, kind, hash, machine, kind, hash),
    env.DB.prepare(DELETE_LOCKFILE_SQL).bind(machine, kind, hash, machine, kind, hash),
  ]);
  if (results[1]?.meta.changes === 0) {
    return "current";
  }

  // Keep the content-addressed KV blob: KV and D1 cannot share a transaction, so deleting it
  // here could race with a concurrent promotion that recreates the metadata for this hash.
  return "deleted";
}
