import {
  BackupsSection,
  BrewSection,
  BunSection,
  ConfigSection,
  FontsSection,
  MachineSection,
  NixSection,
  RestartsSection,
  ScoopSection,
  WingetSection,
} from "@outfitting/contract";
import { Cause, Console, DateTime, Effect, Exit, Result, Schema } from "effect";

import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { errorMessage, toCliFailure } from "@/errors";
import type { CliFailure } from "@/errors";
import { hostPlatform } from "@/platform";
import type { HostPlatform } from "@/platform";
import { runCommand, which } from "@/process";
import { measureConfig } from "@/report/config";
import type { MeasureContext } from "@/report/context";
import { measureFonts } from "@/report/fonts";
import { measureBackups, measureMachine } from "@/report/measure";
import { measureNix } from "@/report/nix";
import { measureBrew, measureBun, measureScoop, measureWinget } from "@/report/packages";
import { pushStatus } from "@/report/push";
import type { Sections } from "@/report/push";
import { findRestarts, restartsChecked } from "@/report/restarts";
import { ui } from "@/ui";

/** The sections this CLI can measure. */
export const SECTIONS = [
  "machine",
  "restarts",
  "backups",
  "nix",
  "config",
  "brew",
  "winget",
  "scoop",
  "bun",
  "fonts",
] as const;
export type SectionName = (typeof SECTIONS)[number];

/** An automatic report gives up after this, so an unreachable Worker never holds up a command. */
const AUTOMATIC_TIMEOUT_MS = 5000;

type Measurer = (context: MeasureContext) => Effect.Effect<Schema.Json | undefined, CliFailure>;

/** Run a measurement that may not apply to this machine, and encode what it found. */
const measured =
  <A>(
    measure: (context: MeasureContext) => Promise<A | undefined>,
    encode: (a: A) => Schema.Json,
  ) =>
  (context: MeasureContext) =>
    tryPromise(() => measure(context)).pipe(
      Effect.map((value) => (value === undefined ? undefined : encode(value))),
    );

const MEASURERS: Record<SectionName, Measurer> = {
  machine: measured(
    (context) => measureMachine(context.platform, { config: context.config, run: context.run }),
    Schema.encodeSync(MachineSection),
  ),
  backups: (context) =>
    measureBackups(context.config).pipe(
      Effect.map(Schema.encodeSync(BackupsSection)),
      Effect.mapError(toCliFailure),
    ),
  nix: measured(measureNix, Schema.encodeSync(NixSection)),
  config: measured(measureConfig, Schema.encodeSync(ConfigSection)),
  brew: measured(measureBrew, Schema.encodeSync(BrewSection)),
  winget: measured(measureWinget, Schema.encodeSync(WingetSection)),
  scoop: measured(measureScoop, Schema.encodeSync(ScoopSection)),
  bun: measured(measureBun, Schema.encodeSync(BunSection)),
  fonts: measured(measureFonts, Schema.encodeSync(FontsSection)),
  restarts: measured(
    (context) => findRestarts({ platform: context.platform, run: context.run }),
    Schema.encodeSync(RestartsSection),
  ),
};

export interface MeasuredSections {
  readonly sections: Sections;
  /** Why a section could not be measured, by section name. */
  readonly failures: Readonly<Partial<Record<SectionName, string>>>;
}

export interface MeasureOptions {
  /** Refresh remote metadata first; see `MeasureContext.refresh`. */
  readonly refresh?: boolean;
  /** Write fleet-wide data to the Worker; see `MeasureContext.publish`. */
  readonly publish?: boolean;
  readonly platform?: HostPlatform;
  /** The `restarts` section a command already checked, reported instead of checking again. */
  readonly restarts?: RestartsSection;
}

/** The section's measurer, or one that returns the `restarts` section a command already checked. */
const measurerFor = (name: SectionName, options: MeasureOptions): Measurer => {
  const known = name === "restarts" ? options.restarts : undefined;
  return known === undefined
    ? MEASURERS[name]
    : measured(async () => known, Schema.encodeSync(RestartsSection));
};

/**
 * Measure `names` on this machine, each stamped with when its measurement started. A section that
 * does not apply here is left out; one that fails is reported in `failures` and left out.
 */
export const measureSections = (names: ReadonlyArray<SectionName>, options: MeasureOptions = {}) =>
  Effect.gen(function* () {
    const context: MeasureContext = {
      platform: options.platform ?? hostPlatform(),
      config: yield* tryPromise(() => loadConfig()),
      refresh: options.refresh ?? false,
      publish: options.publish ?? false,
      run: runCommand,
      which,
    };
    const measure = (name: SectionName) =>
      Effect.gen(function* () {
        const measuredAt = DateTime.toEpochMillis(yield* DateTime.now);
        const data = yield* Effect.result(measurerFor(name, options)(context));
        return { name, measuredAt, data };
      });
    const results = yield* Effect.forEach(names, measure, { concurrency: "unbounded" });
    const sections: Sections = Object.fromEntries(
      results.flatMap(({ name, measuredAt, data }) =>
        Result.isSuccess(data) && data.success !== undefined
          ? [[name, { measured_at: measuredAt, data: data.success }]]
          : [],
      ),
    );
    const failures: MeasuredSections["failures"] = Object.fromEntries(
      results.flatMap(({ name, data }) =>
        Result.isFailure(data) ? [[name, errorMessage(data.failure)]] : [],
      ),
    );
    return { sections, failures } satisfies MeasuredSections;
  });

/** One warning line per section that could not be measured. */
export const warnFailures = (failures: MeasuredSections["failures"]) =>
  Effect.forEach(Object.entries(failures), ([name, reason]) =>
    Console.error(ui.warning(`Could not measure ${name}: ${reason}`)),
  );

/**
 * Measure `names` and push them, warning instead of failing: a status report must never change
 * how a command ends. Says nothing when this machine has no Worker configured.
 */
const reportQuietly = (names: ReadonlyArray<SectionName>, restarts?: RestartsSection) =>
  measureSections(names, restarts === undefined ? {} : { restarts }).pipe(
    Effect.tap(({ failures }) => warnFailures(failures)),
    Effect.flatMap(({ sections }) => pushStatus(sections, { timeoutMs: AUTOMATIC_TIMEOUT_MS })),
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
 * or failed, unless it was interrupted. Never refreshes remote metadata.
 */
export const reportAfterRun =
  (names: ReadonlyArray<SectionName> = ["machine"]) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    self.pipe(
      Effect.onExit((exit) => (Exit.hasInterrupts(exit) ? Effect.void : reportQuietly(names))),
    );

/**
 * `reportAfterRun` with `restarts`, for a command that may replace running programs: after it
 * succeeds, `restartsChecked` names the programs to restart in the final status, and the report
 * sends that section instead of checking again.
 */
export const restartsAndReportAfterRun =
  (
    names: ReadonlyArray<SectionName>,
    find: () => Promise<RestartsSection | undefined> = findRestarts,
  ) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    restartsChecked(find)(self).pipe(
      Effect.onExit((exit) =>
        Exit.hasInterrupts(exit)
          ? Effect.void
          : reportQuietly(
              [...new Set([...names, "restarts" as const])],
              Exit.isSuccess(exit) ? exit.value[1] : undefined,
            ),
      ),
      Effect.map(([result]) => result),
    );
