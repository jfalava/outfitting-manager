import {
  ErrorBody,
  FINGERPRINT_HEADER,
  FINGERPRINT_PATTERN,
  FLEET_MACHINE_ID,
  TAKE_OVER_HEADER,
} from "@outfitting/contract";
import type { Context } from "hono";

import { jsonEncoded } from "@/http";
import { lockfileKey } from "@/lockfiles";
import type { AppEnv } from "@/routes";

interface MachineIdentity {
  fingerprint: string;
  takeOver: boolean;
}

interface FingerprintRow {
  fingerprint: string;
}

interface LockfileKeyRow {
  kind: string;
  hash: string;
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

/**
 * Claim `machine` for this fingerprint when no machine holds it yet, or when the request takes it
 * over. Returns whether the fingerprint holds the ID afterwards. One shared token can still push as
 * anyone; this guards against two machines using one ID by mistake.
 */
async function claimMachine(
  env: Env,
  machine: string,
  { fingerprint, takeOver }: MachineIdentity,
): Promise<boolean> {
  await env.DB.prepare(
    `INSERT INTO machine_fingerprints (machine, fingerprint)
     VALUES (?, ?)
     ON CONFLICT (machine) DO UPDATE SET
       fingerprint = excluded.fingerprint,
       claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE ? = 1`,
  )
    .bind(machine, fingerprint, takeOver ? 1 : 0)
    .run();
  const holder = await env.DB.prepare(
    `SELECT fingerprint
       FROM machine_fingerprints
      WHERE machine = ?`,
  )
    .bind(machine)
    .first<FingerprintRow>();
  return holder?.fingerprint === fingerprint;
}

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
 * The response refusing this request's write to `machine`, or undefined when it may go ahead.
 * Lockfile pushes pass `required: false`: a push without a fingerprint comes from a CLI released
 * before fingerprints, and every machine writes the fleet ID, so nobody claims it.
 */
export async function refuseWrite(
  c: Context<AppEnv>,
  machine: string,
  required: boolean,
): Promise<Response | undefined> {
  const decision = decideWrite(
    readIdentity((name) => c.req.header(name)),
    machine,
    required,
  );
  if ("error" in decision) {
    return jsonEncoded(c, ErrorBody, { error: decision.error }, 400);
  }
  if (decision.claim !== undefined && !(await claimMachine(c.env, machine, decision.claim))) {
    return jsonEncoded(
      c,
      ErrorBody,
      {
        error: `Machine ID ${machine} belongs to another machine. If this machine was reinstalled, push again with --take-over.`,
      },
      409,
    );
  }
  return undefined;
}

/** Remove every lockfile version, status section and fingerprint stored for `machine`. */
export async function deleteMachine(env: Env, machine: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT kind, hash
       FROM lockfiles
      WHERE machine = ?`,
  )
    .bind(machine)
    .all<LockfileKeyRow>();

  await env.DB.batch(
    [
      "lockfile_heads",
      "lockfile_promotions",
      "lockfiles",
      "status_sections",
      "machine_fingerprints",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE machine = ?`).bind(machine)),
  );

  // Delete exact keys, never a prefix: machine IDs may contain ':', so the prefix of `jfalava`
  // would also match `jfalava:aarch64-darwin`. Blobs go only after D1 forgets them, so a failure
  // here leaves unreachable blobs, never metadata that points at a missing blob.
  await Promise.all(
    results.map(({ kind, hash }) => env.LOCKFILES.delete(lockfileKey(machine, kind, hash))),
  );
}
