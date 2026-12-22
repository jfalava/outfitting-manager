import {
  decodeResponse,
  FLEET_MACHINE_ID,
  FontsSection,
  isJsonValue,
  NixSection,
  StatusResponse,
} from "@outfitting/contract";
import type {
  FleetMachine,
  FleetResponse,
  FontsComparison,
  MachineStatus,
  NixComparison,
} from "@outfitting/contract";
import type { Terminal } from "effect";
import { Effect, Option, Schema } from "effect";

import { tryPromise } from "@/effect";
import { CliFailure, errorMessage } from "@/errors";
import { pullInventory } from "@/fonts/inventory";
import type { PrivateFontsInventory } from "@/fonts/inventory";
import { compareNixLocks, readStoredLock } from "@/report/nix";
import { resolveLockfileCredentials } from "@/sync/keychain";
import type { WorkerResponseError } from "@/sync/request";
import { requestEffect } from "@/sync/request";
import type { LockfileCredentials } from "@/sync/types";
import { NIX_LOCK_KIND } from "@/update/nix/types";

/** `GET /status`, decoded. */
export const readStatus = (credentials: LockfileCredentials) =>
  Effect.gen(function* () {
    const response = yield* requestEffect(["status"], {}, credentials);
    const raw: unknown = yield* tryPromise(() => response.json());
    const decoded = isJsonValue(raw) ? decodeResponse(StatusResponse, raw, "status") : undefined;
    if (decoded === undefined) {
      return yield* new CliFailure({ message: "Worker returned an invalid status response." });
    }
    return decoded;
  });

const decodeNix = Schema.decodeUnknownOption(NixSection);
const decodeFonts = Schema.decodeUnknownOption(FontsSection);

/** What `fleet` compares for one machine, with why each comparison could not be made. */
interface Compared {
  nix?: NixComparison;
  fonts?: FontsComparison;
  errors: Record<string, string>;
}

/** One comparison's outcome: what it found, or why it could not be made. */
interface ComparisonResult<A> {
  comparison?: A;
  error?: string;
}

function compareOrError(lock: string, newest: string): ComparisonResult<NixComparison> {
  try {
    return { comparison: compareNixLocks(lock, newest) };
  } catch (error) {
    return { error: `could not compare locks: ${errorMessage(error)}` };
  }
}

const compareNix = (machine: MachineStatus, newest: string | undefined) =>
  Effect.gen(function* (): Effect.fn.Return<
    ComparisonResult<NixComparison>,
    WorkerResponseError | CliFailure | Terminal.QuitError
  > {
    const section = Option.getOrUndefined(decodeNix(machine.sections.nix?.data));
    if (section === undefined) {
      return {};
    }
    if (newest === undefined) {
      return {
        error:
          "no newest lock yet; run 'outfitting-manager report --push' on a Nix machine to build it",
      };
    }
    const lock = yield* readStoredLock(machine.machine, section.lock_kind);
    if (lock === undefined) {
      return { error: `no ${section.lock_kind} lock stored for ${machine.machine}` };
    }
    return compareOrError(lock, newest);
  });

/** Installed fonts against the inventory, by PostScript name. */
export function compareFonts(
  installed: ReadonlyArray<string>,
  inventory: PrivateFontsInventory,
): FontsComparison {
  const names = new Set(installed);
  const missing = inventory.faces
    .map((face) => face.postscriptName)
    .filter((name) => !names.has(name));
  return { faces: inventory.faces.length, missing: missing.toSorted() };
}

function fontsResult(
  machine: MachineStatus,
  inventory: PrivateFontsInventory | undefined,
): ComparisonResult<FontsComparison> {
  const section = Option.getOrUndefined(decodeFonts(machine.sections.fonts?.data));
  if (section === undefined) {
    return {};
  }
  return inventory === undefined
    ? { error: "no private-fonts inventory is published" }
    : { comparison: compareFonts(section.postscript_names, inventory) };
}

const compareMachine = (
  machine: MachineStatus,
  newestLock: string | undefined,
  inventory: PrivateFontsInventory | undefined,
) =>
  Effect.gen(function* () {
    const nix = yield* compareNix(machine, newestLock);
    const fonts = fontsResult(machine, inventory);
    let compared: Compared = { errors: {} };
    if (nix.comparison !== undefined) {
      compared = { ...compared, nix: nix.comparison };
    }
    if (fonts.comparison !== undefined) {
      compared = { ...compared, fonts: fonts.comparison };
    }
    if (nix.error !== undefined) {
      compared = { ...compared, errors: { ...compared.errors, nix: nix.error } };
    }
    if (fonts.error !== undefined) {
      compared = { ...compared, errors: { ...compared.errors, fonts: fonts.error } };
    }
    return compared;
  });

function fleetMachine(machine: MachineStatus, compared: Compared): FleetMachine {
  let entry: FleetMachine = {
    machine: machine.machine,
    sections: machine.sections,
    comparison_errors: compared.errors,
  };
  if (compared.nix !== undefined) {
    entry = { ...entry, nix: compared.nix };
  }
  if (compared.fonts !== undefined) {
    entry = { ...entry, fonts: compared.fonts };
  }
  return entry;
}

/**
 * Every machine's last report, with what `fleet` compares when it reads: each Nix machine's
 * stored lock against the newest lock, and each machine's installed fonts against the inventory.
 * Comparing at read time keeps a sleeping machine's view current with the newest lock and fonts.
 */
export const readFleet = Effect.gen(function* () {
  // Resolve these first, so a missing token is asked for once and not by every request below.
  const credentials = yield* resolveLockfileCredentials;
  // Do not wait for the status to learn whether a machine needs the newest lock or the inventory;
  // when none does, neither does their failure matter.
  const [{ machines }, newestLockRead, inventoryRead] = yield* Effect.all(
    [
      readStatus(credentials),
      Effect.result(readStoredLock(FLEET_MACHINE_ID, NIX_LOCK_KIND, credentials)),
      Effect.result(pullInventory),
    ],
    { concurrency: "unbounded" },
  );
  const needsNix = machines.some((machine) => machine.sections.nix !== undefined);
  const needsFonts = machines.some((machine) => machine.sections.fonts !== undefined);
  const newestLock = needsNix ? yield* Effect.fromResult(newestLockRead) : undefined;
  const inventory = needsFonts ? yield* Effect.fromResult(inventoryRead) : undefined;
  const compared = yield* Effect.forEach(
    machines,
    (machine) =>
      compareMachine(machine, newestLock, inventory?.inventory).pipe(
        Effect.map((comparison) => fleetMachine(machine, comparison)),
      ),
    { concurrency: 4 },
  );
  return { machines: compared } satisfies FleetResponse;
});
