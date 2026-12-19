import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { URL } from "node:url";

export const migrations = new URL("../migrations/", import.meta.url);

/** D1 and KV stand-ins over in-memory SQLite and a Map, covering the binding methods the Worker calls. */
export function storage() {
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(migrations)
    .filter((file) => file.endsWith(".sql"))
    .toSorted()) {
    db.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  const statement = (sql: string, params: SQLInputValue[] = []) => ({
    bind: (...values: SQLInputValue[]) => statement(sql, values),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    // A batch returns a query's rows and a write's change count, as D1's does.
    run: () => {
      const prepared = db.prepare(sql);
      return prepared.columns().length > 0
        ? { results: prepared.all(...params), meta: { changes: 0 } }
        : { results: [], meta: { changes: Number(prepared.run(...params).changes) } };
    },
  });
  const blobs = new Map<string, ArrayBuffer>();
  const partialEnv = {
    OUTFITTING_SYNC_TOKEN: { get: async () => "token" },
    DB: {
      prepare: (sql: string) => statement(sql),
      // D1 batches run as one transaction.
      batch: async (statements: ReturnType<typeof statement>[]) => {
        db.exec("BEGIN");
        try {
          const results = statements.map((entry) => entry.run());
          db.exec("COMMIT");
          return results;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
    LOCKFILES: {
      put: async (key: string, value: ArrayBuffer) => void blobs.set(key, value),
      get: async (key: string) => blobs.get(key) ?? null,
      delete: async (key: string) => void blobs.delete(key),
    },
  };
  // SAFETY: a test double. The Worker calls only these binding methods; a call to anything
  // else fails the test.
  // oxlint-disable-next-line quality/no-chained-type-assertions -- the stand-ins implement only the binding methods the Worker calls.
  return { env: partialEnv as unknown as Env, blobs };
}
