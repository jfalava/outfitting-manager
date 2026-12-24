import { FLEET_MACHINE_ID, TAKE_OVER_HEADER } from "@outfitting/contract";
import type { DeleteMachineBody } from "@outfitting/contract";
import { Console, DateTime, Effect, Schema } from "effect";

import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { confirmPlan } from "@/fonts/display";
import { formatAge } from "@/report/display";
import { readStatus } from "@/report/fleet";
import { resolveLockfileCredentials } from "@/sync/keychain";
import { fetchLockfileKinds } from "@/sync/list";
import { quotedHash, requestEffect, WorkerResponseError } from "@/sync/request";
import { ui } from "@/ui";

const fail = (message: string) => Effect.fail(new CliFailure({ message }));

export const isStatus = (status: number) => (error: unknown) =>
  Schema.is(WorkerResponseError)(error) && error.status === status;

/** The current version of `machine`'s `kind` lockfile and its hash, or undefined without one. */
export const readHead = (machine: string, kind: string) =>
  requestEffect(["lockfiles", machine, kind]).pipe(
    Effect.flatMap((response) =>
      tryPromise(async () => {
        const hash = quotedHash(response.headers.get("ETag"));
        if (hash === undefined) {
          throw new Error(`The Worker sent ${machine}/${kind} without a SHA-256 ETag.`);
        }
        return { body: new Uint8Array(await response.arrayBuffer()), hash };
      }),
    ),
    Effect.catchIf(isStatus(404), () => Effect.undefined),
  );

/**
 * Delete `machine` from the Worker, or fail with `changed` when its current lockfiles are not
 * `heads`. `takeOver` deletes an ID that another machine holds.
 */
export const deleteMachine = (
  machine: string,
  heads: DeleteMachineBody["heads"],
  changed: string,
  takeOver = false,
) =>
  requestEffect(["machines", machine], {
    method: "DELETE",
    body: new TextEncoder().encode(JSON.stringify({ heads } satisfies DeleteMachineBody)),
    headers: {
      "Content-Type": "application/json",
      ...(takeOver ? { [TAKE_OVER_HEADER]: "true" } : null),
    },
  }).pipe(
    Effect.catchIf(isStatus(404), () =>
      fail("The Worker cannot delete machines yet; deploy the API first."),
    ),
    Effect.catchIf(isStatus(412), () => fail(changed)),
  );

/** What `fleet remove` prints, shared with `debug output`. */
export const removeOutput = {
  plan: (machine: string, seen: string | undefined, kinds: ReadonlyArray<string>) =>
    [
      ui.heading(`Remove ${machine} from the fleet`),
      `  Last report: ${seen ?? "never"}`,
      `  Lockfiles, with their history: ${kinds.length === 0 ? "none" : kinds.join(", ")}`,
      ui.muted("  If it is still in use, its next report lists it again, without that history."),
    ].join("\n"),
  removed: (machine: string) => ui.success(`Removed ${machine} from the fleet.`),
  kept: (machine: string) => ui.muted(`Kept ${machine}.`),
};

/** Forget a machine that is gone: its status, and its lockfiles with their history. */
export const removeMachine = ({ machine, yes }: { machine: string; yes: boolean }) =>
  Effect.gen(function* () {
    const { machineId } = yield* tryPromise(() => loadConfig());
    if (machine === machineId) {
      return yield* fail(
        `${machine} is this machine, and its next report would list it again. Run this from another machine.`,
      );
    }
    if (machine === FLEET_MACHINE_ID) {
      return yield* fail(`${FLEET_MACHINE_ID} holds fleet-wide state and is not a machine.`);
    }
    const status = yield* readStatus(yield* resolveLockfileCredentials);
    const entry = status.machines.find((candidate) => candidate.machine === machine);
    const heads: Record<string, string> = {};
    for (const kind of yield* fetchLockfileKinds(machine)) {
      const head = yield* readHead(machine, kind);
      if (head !== undefined) {
        heads[kind] = head.hash;
      }
    }
    const kinds = Object.keys(heads);
    if (entry === undefined && kinds.length === 0) {
      return yield* fail(
        `The Worker has nothing for ${machine}. 'outfitting-manager fleet show' lists the machines.`,
      );
    }
    const measured = Object.values(entry?.sections ?? {}).map((section) => section.measured_at);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const seen = measured.length === 0 ? undefined : formatAge(now - Math.max(...measured));
    yield* Console.log(removeOutput.plan(machine, seen, kinds));
    if (!(yield* confirmPlan(yes, `Remove ${machine}? This cannot be undone.`))) {
      return yield* Console.log(removeOutput.kept(machine));
    }
    yield* deleteMachine(
      machine,
      heads,
      `${machine} pushed a lockfile just now, so it is still in use and was kept.`,
      true,
    );
    return yield* Console.log(removeOutput.removed(machine));
  });
