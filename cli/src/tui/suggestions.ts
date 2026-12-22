import { lstat, realpath } from "node:fs/promises";

import { MachineSection } from "@outfitting/contract";
import { DateTime, Effect, Option, Schema } from "effect";

import { Backup } from "@/backups/backup";
import { backupLive } from "@/backups/live";
import type { JobState } from "@/backups/model";
import { Settings } from "@/backups/settings";
import { loadConfig } from "@/config";
import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { hostPlatform } from "@/platform";
import { formatAge } from "@/report/display";
import { readStatus } from "@/report/fleet";
import { backupPlatformFor, profileNames } from "@/source/contract";
import { KNOWN_LOCKFILE_KINDS } from "@/sync/files";
import { configuredCredentials } from "@/sync/keychain";
import type { CommandNode, Field, FieldValues } from "@/tui/command-tree";
import { NIXOS_SYSTEM_PROFILE } from "@/update/nix/activate";
import { formatBytes } from "@/update/nix/progress";
import { NIXOS_SAFE_PROFILE, systemGenerations } from "@/update/nix/rollback";

/** A value to pick instead of typing it. */
export interface Suggestion {
  readonly value: string;
  readonly note: string;
  /** Values of other fields that go with it; an empty one clears the field. */
  readonly also?: Readonly<Record<string, string>>;
}

const plain = (value: string): Suggestion => ({ value, note: "" });
const age = (now: number, time: DateTime.Utc) => formatAge(now - DateTime.toEpochMillis(time));
const size = (of: { readonly files: number; readonly bytes: number }) =>
  `${of.files.toLocaleString("en-US")} files, ${formatBytes(of.bytes)}`;

/** Runs `lookup` for the backup profile the form names, or the configured one. */
const withBackups = <A, E>(
  values: FieldValues,
  lookup: Effect.Effect<A, E, Settings | Backup>,
): Effect.Effect<A, unknown> => {
  const profile = (values.get("--profile") ?? "").trim();
  return lookup.pipe(Effect.provide(backupLive(profile === "" ? undefined : profile)));
};

/** The jobs with a backup that waits for `backups accept` or `backups reject`. */
export function heldBackups(states: ReadonlyArray<JobState>) {
  return states.flatMap(({ job, outcome, candidate, current }) =>
    outcome === "review-required" && candidate !== undefined
      ? [
          {
            job,
            id: candidate.id,
            note: `${size(candidate)}${current === undefined ? "" : `, was ${size(current)}`}`,
          },
        ]
      : [],
  );
}

const jobs = Effect.gen(function* () {
  const { jobs: names } = yield* Settings;
  const states = yield* (yield* Backup).status;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return names.map((value): Suggestion => {
    const state = states.find(({ job }) => job === value);
    return {
      value,
      note:
        state === undefined
          ? "no backup yet"
          : `${state.outcome}${state.acceptedAt === undefined ? "" : ` · last accepted ${age(now, state.acceptedAt)}`}`,
      // A snapshot belongs to one job, so another job needs another snapshot.
      also: { "snapshot-id": "" },
    };
  });
});

const held = Effect.gen(function* () {
  const waiting = heldBackups(yield* (yield* Backup).status);
  return waiting.length > 0
    ? waiting
    : yield* new CliFailure({ message: "No backup waits for review." });
});

const snapshots = Effect.fn(function* (values: FieldValues) {
  const job = (values.get("job") ?? "").trim();
  if (job === "") {
    return yield* new CliFailure({ message: "Set job first to list its snapshots." });
  }
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const found = yield* (yield* Backup).snapshots(job);
  return found
    .toSorted((left, right) => DateTime.Order(right.time, left.time))
    .map((snapshot): Suggestion => {
      const { summary } = snapshot;
      const detail =
        summary === undefined
          ? ""
          : ` · ${size({ files: summary.total_files_processed, bytes: summary.total_bytes_processed })}`;
      return { value: snapshot.id ?? "", note: `${age(now, snapshot.time)}${detail}` };
    });
});

const machines = Effect.gen(function* () {
  // Reading credentials the usual way asks for missing ones, which would draw under the screen.
  const credentials = yield* tryPromise(configuredCredentials);
  if (credentials === undefined) {
    return yield* new CliFailure({ message: "No sync Worker URL or token is stored." });
  }
  const status = yield* readStatus(credentials);
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return status.machines.map(({ machine, sections }): Suggestion => {
    const section = sections["machine"];
    const facts = Option.getOrUndefined(Schema.decodeUnknownOption(MachineSection)(section?.data));
    const seen = section === undefined ? "" : `seen ${formatAge(now - section.measured_at)}`;
    return {
      value: machine,
      note: [facts === undefined ? "" : `${facts.platform} ${facts.arch}`, seen]
        .filter((part) => part !== "")
        .join(" · "),
    };
  });
});

const generations = Effect.gen(function* () {
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return yield* tryPromise(async () => {
    const { generations: found, current } = await systemGenerations(NIXOS_SYSTEM_PROFILE);
    const safe = await realpath(NIXOS_SAFE_PROFILE).catch(() => undefined);
    return Promise.all(
      found.map(async ({ number, link }): Promise<Suggestion> => {
        const notes = [
          formatAge(now - (await lstat(link)).mtimeMs),
          number === current ? "current" : "",
          (await realpath(link)) === safe ? "marked safe" : "",
        ];
        return { value: String(number), note: notes.filter((note) => note !== "").join(" · ") };
      }),
    );
  });
});

const profiles = (node: CommandNode) =>
  tryPromise(async (): Promise<ReadonlyArray<Suggestion>> => {
    const { backups, declarations } = await loadConfig();
    const platform = hostPlatform();
    return node.path.startsWith("backups ")
      ? Object.entries(backups?.profiles ?? {})
          .filter(([, profile]) => profile.platform === backupPlatformFor(platform))
          .map(([name]) => plain(name))
      : profileNames(declarations, platform).map(plain);
  });

/**
 * Values this machine, its backups or its fleet have for `field`, or undefined when the field is
 * only typed. It fails with the reason when a lookup cannot be made; typing a value still works.
 */
export function suggestionsFor(
  node: CommandNode,
  field: Field,
  values: FieldValues,
): Effect.Effect<ReadonlyArray<Suggestion>, unknown> | undefined {
  const reviews = node.path === "backups accept" || node.path === "backups reject";
  switch (field.label) {
    case "job":
    case "--job":
      return withBackups(
        values,
        reviews
          ? held.pipe(
              Effect.map((waiting) =>
                waiting.map(({ job, id, note }) => ({
                  value: job,
                  note,
                  also: { "snapshot-id": id },
                })),
              ),
            )
          : jobs,
      );
    case "snapshot-id":
      return withBackups(
        values,
        reviews
          ? held.pipe(
              Effect.map((waiting) =>
                waiting.map(({ job, id, note }) => ({
                  value: id,
                  note: `${job} · ${note}`,
                  also: { job },
                })),
              ),
            )
          : snapshots(values),
      );
    case "machine":
      return machines;
    case "--generation":
      return generations;
    case "kind":
      return Effect.succeed(KNOWN_LOCKFILE_KINDS.map(plain));
    case "--profile":
      return profiles(node);
    default:
      return undefined;
  }
}
