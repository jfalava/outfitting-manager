import {
  ErrorBody,
  FINGERPRINT_HEADER,
  FINGERPRINT_PATTERN,
  FLEET_MACHINE_ID,
  TAKE_OVER_HEADER,
} from "@outfitting/contract";
import type { Context } from "hono";

import { jsonEncoded } from "@/http";
import type { AppEnv } from "@/routes";

interface MachineIdentity {
  fingerprint: string;
  takeOver: boolean;
}

interface FingerprintRow {
  fingerprint: string;
}

/**
 * The fingerprint headers of a request: undefined when it sends none, an error message when the
 * fingerprint is malformed.
 */
function readIdentity(
  header: (name: string) => string | undefined,
): MachineIdentity | string | undefined {
  const fingerprint = header(FINGERPRINT_HEADER)?.trim();
  if (fingerprint === undefined) {
    return undefined;
  }
  if (!FINGERPRINT_PATTERN.test(fingerprint)) {
    return `${FINGERPRINT_HEADER} must be 32 lowercase hex characters.`;
  }
  return { fingerprint, takeOver: header(TAKE_OVER_HEADER)?.trim() === "true" };
}

const CLAIM_MACHINE_SQL = `INSERT INTO machine_fingerprints (machine, fingerprint)
VALUES (?, ?)
ON CONFLICT (machine) DO UPDATE SET
  fingerprint = excluded.fingerprint,
  claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE ? = 1`;

const HOLDER_SQL = "SELECT fingerprint FROM machine_fingerprints WHERE machine = ?";

type WriteDecision = { error: string } | { claim?: MachineIdentity };

function decideWrite(
  identity: MachineIdentity | string | undefined,
  machine: string,
  required: boolean,
): WriteDecision {
  if (typeof identity === "string") {
    return { error: identity };
  }
  if (identity === undefined) {
    return required ? { error: "A machine fingerprint is required." } : {};
  }
  if (machine === FLEET_MACHINE_ID) {
    return required ? { error: `${FLEET_MACHINE_ID} is the fleet ID, not a machine.` } : {};
  }
  return { claim: identity };
}

/**
 * Claim `machine` for this fingerprint and run `statements`, in one batch. Returns the statements'
 * results, or undefined when another machine holds the ID.
 */
async function batchAfterClaim<Row>(
  { DB }: Env,
  machine: string,
  { fingerprint, takeOver }: MachineIdentity,
  statements: readonly D1PreparedStatement[],
): Promise<D1Result<Row>[] | undefined> {
  const [, holder, ...results] = await DB.batch<FingerprintRow & Row>([
    DB.prepare(CLAIM_MACHINE_SQL).bind(machine, fingerprint, takeOver ? 1 : 0),
    DB.prepare(HOLDER_SQL).bind(machine),
    ...statements,
  ]);
  return holder?.results[0]?.fingerprint === fingerprint ? results : undefined;
}

/**
 * Claim `machine` for this request's fingerprint when no machine holds it yet, or when the request
 * takes it over, and run `statements` after the claim in the same D1 batch. Returns their results,
 * or the response refusing the request. One shared token can still push as anyone; the claim guards
 * against two machines using one ID by mistake.
 *
 * The statements run even when another machine holds the ID, so a write among them must check that
 * the fingerprint it is given holds it.
 *
 * Lockfile pushes pass `required: false`: a push without a fingerprint comes from a CLI released
 * before fingerprints, and every machine writes the fleet ID, so nobody claims it.
 */
export async function claimedBatch<Row>(
  c: Context<AppEnv>,
  machine: string,
  required: boolean,
  statements: (fingerprint: string | null) => D1PreparedStatement[],
): Promise<D1Result<Row>[] | Response> {
  const decision = decideWrite(
    readIdentity((name) => c.req.header(name)),
    machine,
    required,
  );
  if ("error" in decision) {
    return jsonEncoded(c, ErrorBody, { error: decision.error }, 400);
  }
  const { claim } = decision;
  if (claim === undefined) {
    return c.env.DB.batch<Row>(statements(null));
  }
  const results = await batchAfterClaim<Row>(c.env, machine, claim, statements(claim.fingerprint));
  return (
    results ??
    jsonEncoded(
      c,
      ErrorBody,
      {
        error: `Machine ID ${machine} belongs to another machine. If this machine was reinstalled, push again with --take-over.`,
      },
      409,
    )
  );
}

/**
 * Whether this request may delete `machine`, or the response refusing it. A request that takes over
 * another machine's ID claims nothing: when the delete is then refused because that machine still
 * pushes, the ID must stay with it.
 */
export async function refuseDelete(
  c: Context<AppEnv>,
  machine: string,
): Promise<Response | undefined> {
  const decision = decideWrite(
    readIdentity((name) => c.req.header(name)),
    machine,
    true,
  );
  if ("claim" in decision && decision.claim?.takeOver === true) {
    return undefined;
  }
  const claimed = await claimedBatch(c, machine, true, () => []);
  return claimed instanceof Response ? claimed : undefined;
}

// Whether `machine`'s current lockfiles are exactly the JSON object of hashes by kind.
const HEADS_MATCH_SQL = `(SELECT COUNT(*) FROM lockfile_heads WHERE machine = ?1)
    = (SELECT COUNT(*) FROM json_each(?2))
  AND NOT EXISTS (
    SELECT 1 FROM json_each(?2) AS expected
    WHERE NOT EXISTS (
      SELECT 1 FROM lockfile_heads
      WHERE machine = ?1 AND kind = expected.key AND hash = expected.value
    )
  )`;

interface MatchedRow {
  matched: number;
}

/**
 * Remove every lockfile version, status section and fingerprint stored for `machine`, unless its
 * current lockfiles differ from `heads`: then it deletes nothing and returns "changed".
 *
 * One batch, so one transaction. Every delete but the last checks the heads, which stay as they
 * were until the heads themselves go; lockfiles go last because heads and promotions reference
 * them.
 *
 * Keep the content-addressed KV blobs, as deleteLockfileVersion does: a push without If-Match can
 * recreate a version and make it head after this batch, so deleting the blobs afterwards could
 * leave a head whose blob is gone.
 */
export async function deleteMachine(
  env: Env,
  machine: string,
  heads: Readonly<Record<string, string>>,
): Promise<"changed" | "deleted"> {
  const expected = JSON.stringify(heads);
  const [decision] = await env.DB.batch<MatchedRow>([
    env.DB.prepare(`SELECT ${HEADS_MATCH_SQL} AS matched`).bind(machine, expected),
    ...["status_sections", "machine_fingerprints", "lockfile_promotions", "lockfile_heads"].map(
      (table) =>
        env.DB.prepare(`DELETE FROM ${table} WHERE machine = ?1 AND ${HEADS_MATCH_SQL}`).bind(
          machine,
          expected,
        ),
    ),
    env.DB.prepare(
      `DELETE FROM lockfiles
        WHERE machine = ?1
          AND NOT EXISTS (SELECT 1 FROM lockfile_heads WHERE machine = ?1)
          AND NOT EXISTS (SELECT 1 FROM lockfile_promotions WHERE machine = ?1)`,
    ).bind(machine),
  ]);
  return decision?.results[0]?.matched === 1 ? "deleted" : "changed";
}
