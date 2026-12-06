import { BackupsSection, MachineSection } from "@outfitting/contract";
import { Cause, Console, DateTime, Effect, Exit, Schema } from "effect";

import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { errorMessage } from "@/errors";
import { hostPlatform } from "@/platform";
import type { HostPlatform } from "@/platform";
import { measureBackups, measureMachine } from "@/report/measure";
import { pushStatus } from "@/report/push";
import type { Sections } from "@/report/push";
import { ui } from "@/ui";

/** The sections this CLI can measure. */
export const SECTIONS = ["machine", "backups"] as const;
export type SectionName = (typeof SECTIONS)[number];

/** An automatic report gives up after this, so an unreachable Worker never holds up a command. */
const AUTOMATIC_TIMEOUT_MS = 5000;

const encodeMachine = Schema.encodeSync(MachineSection);
const encodeBackups = Schema.encodeSync(BackupsSection);

/** Measure `names` on this machine, each stamped with when its measurement started. */
export const measureSections = (
  names: ReadonlyArray<SectionName>,
  platform: HostPlatform = hostPlatform(),
) =>
  Effect.gen(function* () {
    const config = yield* tryPromise(() => loadConfig());
    const measure = (name: SectionName) =>
      Effect.gen(function* () {
        const measuredAt = DateTime.toEpochMillis(yield* DateTime.now);
        const data: Schema.Json =
          name === "machine"
            ? encodeMachine(yield* tryPromise(() => measureMachine(platform, { config })))
            : encodeBackups(yield* measureBackups(config));
        return [name, { measured_at: measuredAt, data }] as const;
      });
    const measured = yield* Effect.forEach(names, measure);
    return Object.fromEntries(measured) satisfies Sections;
  });

/**
 * Measure `names` and push them, warning instead of failing: a status report must never change
 * how a command ends. Says nothing when this machine has no Worker configured.
 */
const reportQuietly = (names: ReadonlyArray<SectionName>) =>
  measureSections(names).pipe(
    Effect.flatMap((sections) => pushStatus(sections, { timeoutMs: AUTOMATIC_TIMEOUT_MS })),
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Console.error(
        ui.warning(
          `Could not report this machine's status: ${errorMessage(Cause.squash(cause))}. The next run sends it.`,
        ),
      ),
    ),
  );

/**
 * Report this machine's status after a command that changes it, whether the command succeeded
 * or failed, unless it was interrupted.
 */
export const reportAfterRun =
  (names: ReadonlyArray<SectionName> = ["machine"]) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.onExit((exit) => (Exit.hasInterrupts(exit) ? Effect.void : reportQuietly(names))),
    );
