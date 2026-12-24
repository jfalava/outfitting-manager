import {
  DeleteMachineBody,
  ErrorBody,
  isJsonValue,
  SECTION_NAME_PATTERN,
  StatusPush,
  StatusPushResponse,
  StatusResponse,
} from "@outfitting/contract";
import type { JsonValue, MachineStatus } from "@outfitting/contract";
import { Schema } from "effect";
import type { Context, Hono } from "hono";

import { jsonEncoded } from "@/http";
import { claimedBatch, deleteMachine, refuseDelete } from "@/machines";
import type { AppEnv } from "@/routes";

/** A section measured further ahead than this is refused, so a fast clock cannot pin it. */
const MAX_CLOCK_SKEW_MS = 10 * 60 * 1000;

/** Stays well under D1's 2 MB row limit. */
const MAX_SECTION_BYTES = 512 * 1024;

interface SectionRow {
  machine: string;
  section: string;
  measured_at: number;
  received_at: number;
  schema: number;
  cli_version: string;
  data: string;
}

/**
 * Replace a stored section only with a newer measurement, and only while the pushing machine holds
 * the ID: this runs in the batch that claims it, whether or not the claim succeeds.
 */
const UPSERT_SECTION_SQL = `INSERT INTO status_sections
  (machine, section, measured_at, received_at, schema, cli_version, data)
SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
WHERE EXISTS (SELECT 1 FROM machine_fingerprints WHERE machine = ?1 AND fingerprint = ?8)
ON CONFLICT (machine, section) DO UPDATE SET
  measured_at = excluded.measured_at,
  received_at = excluded.received_at,
  schema = excluded.schema,
  cli_version = excluded.cli_version,
  data = excluded.data
WHERE excluded.measured_at > status_sections.measured_at`;

function pushProblem(push: StatusPush, receivedAt: number): string | undefined {
  for (const [name, section] of Object.entries(push.sections)) {
    if (!SECTION_NAME_PATTERN.test(name)) {
      return `Invalid section name ${JSON.stringify(name)}.`;
    }
    if (section.measured_at > receivedAt + MAX_CLOCK_SKEW_MS) {
      return `Section ${name} was measured in the future; check this machine's clock.`;
    }
    if (JSON.stringify(section.data).length > MAX_SECTION_BYTES) {
      return `Section ${name} is larger than ${MAX_SECTION_BYTES} bytes.`;
    }
  }
  return undefined;
}

/** The decoded push, or the reason it is refused. */
async function readPush(c: Context<AppEnv>, receivedAt: number): Promise<StatusPush | string> {
  let push: StatusPush;
  try {
    push = Schema.decodeUnknownSync(StatusPush)(await c.req.json());
  } catch {
    return "Invalid status snapshot.";
  }
  return pushProblem(push, receivedAt) ?? push;
}

/**
 * Claim the ID and store each pushed section that is newer than the stored one; return which were,
 * or the response refusing the push.
 */
async function storeSections(
  c: Context<AppEnv>,
  machine: string,
  push: StatusPush,
  receivedAt: number,
): Promise<StatusPushResponse | Response> {
  const sections = Object.entries(push.sections);
  const results = await claimedBatch(c, machine, true, (fingerprint) =>
    sections.map(([name, section]) =>
      c.env.DB.prepare(UPSERT_SECTION_SQL).bind(
        machine,
        name,
        section.measured_at,
        receivedAt,
        push.schema,
        push.cli_version,
        JSON.stringify(section.data),
        fingerprint,
      ),
    ),
  );
  if (results instanceof Response) {
    return results;
  }
  const names = sections.map(([name]) => name);
  return {
    accepted: names.filter((_, index) => results[index]?.meta.changes === 1),
    ignored: names.filter((_, index) => results[index]?.meta.changes !== 1),
  };
}

function storedData(data: string): JsonValue {
  const value: unknown = JSON.parse(data);
  if (!isJsonValue(value)) {
    throw new Error("Stored status section is not JSON.");
  }
  return value;
}

function groupByMachine(rows: readonly SectionRow[]): MachineStatus[] {
  const machines = new Map<string, MachineStatus>();
  for (const { machine, section, data, ...stored } of rows) {
    const entry = machines.get(machine) ?? { machine, sections: {} };
    machines.set(machine, {
      machine,
      sections: { ...entry.sections, [section]: { ...stored, data: storedData(data) } },
    });
  }
  return [...machines.values()];
}

export function registerStatusRoutes(app: Hono<AppEnv>): void {
  app.put("/status/:machine", async (c) => {
    const machine = c.req.param("machine");
    const receivedAt = Date.now();
    const push = await readPush(c, receivedAt);
    if (typeof push === "string") {
      return jsonEncoded(c, ErrorBody, { error: push }, 400);
    }
    const stored = await storeSections(c, machine, push, receivedAt);
    return stored instanceof Response ? stored : jsonEncoded(c, StatusPushResponse, stored);
  });

  app.get("/status", async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT machine, section, measured_at, received_at, schema, cli_version, data
         FROM status_sections
        ORDER BY machine ASC, section ASC`,
    ).all<SectionRow>();
    return jsonEncoded(c, StatusResponse, { machines: groupByMachine(results) });
  });

  /**
   * Forget a machine ID entirely, for `fleet remove` and the last step of `sync rename`. An ID no fingerprint holds yet,
   * such as one only an older CLI pushed, is claimed by this request first. Deletes nothing, with
   * 412, when the machine's current lockfiles are not the ones the body names.
   */
  app.delete("/machines/:machine", async (c) => {
    const machine = c.req.param("machine");
    let body: DeleteMachineBody;
    try {
      body = Schema.decodeUnknownSync(DeleteMachineBody)(await c.req.json());
    } catch {
      return jsonEncoded(
        c,
        ErrorBody,
        { error: "The body must name the machine's current lockfile hashes by kind." },
        400,
      );
    }
    const refused = await refuseDelete(c, machine);
    if (refused !== undefined) {
      return refused;
    }
    if ((await deleteMachine(c.env, machine, body.heads)) === "changed") {
      return jsonEncoded(
        c,
        ErrorBody,
        { error: `The lockfiles of ${machine} changed since they were read.` },
        412,
      );
    }
    return c.body(null, 204);
  });
}
