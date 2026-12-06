import { Schema } from "effect";

/**
 * Machine ID that holds fleet-wide state, such as the private-font inventory. It is never a real
 * machine, so status pushes and fingerprints refuse it.
 */
export const FLEET_MACHINE_ID = "outfitting";

/** Request header carrying the pushing machine's fingerprint: a random ID it creates once. */
export const FINGERPRINT_HEADER = "Outfitting-Fingerprint";

/** Request header that lets a push reclaim a machine ID another fingerprint holds (`true`). */
export const TAKE_OVER_HEADER = "Outfitting-Take-Over";

/** 32 lowercase hex characters. */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{32}$/;

export const Fingerprint = Schema.String.check(Schema.isPattern(FINGERPRINT_PATTERN));
export type Fingerprint = Schema.Schema.Type<typeof Fingerprint>;

/**
 * Version of the status snapshot shape. Changes are additive only; raise it when a reader needs to
 * know that a section gained something it cannot show.
 */
export const STATUS_SCHEMA = 1;

/** Lowercase section names such as `machine` or `backups`. */
export const SECTION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const SectionName = Schema.String.check(Schema.isPattern(SECTION_NAME_PATTERN));
export type SectionName = Schema.Schema.Type<typeof SectionName>;

/** Milliseconds since the Unix epoch. */
const EpochMillis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const SchemaVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** One section as a machine pushes it. The Worker stores `data` without reading it. */
export const StatusSectionPush = Schema.Struct({
  measured_at: EpochMillis,
  data: Schema.Json,
});
export type StatusSectionPush = Schema.Schema.Type<typeof StatusSectionPush>;

/**
 * Body of `PUT /status/{machine}`. Section names are plain strings here so that a malformed name
 * reaches the Worker, which refuses it, instead of being dropped silently by decoding.
 */
export const StatusPush = Schema.Struct({
  schema: SchemaVersion,
  cli_version: Schema.String.check(Schema.isMinLength(1)),
  sections: Schema.Record(Schema.String, StatusSectionPush),
});
export type StatusPush = Schema.Schema.Type<typeof StatusPush>;

/** Which pushed sections replaced the stored ones, and which were older and left alone. */
export const StatusPushResponse = Schema.Struct({
  accepted: Schema.Array(SectionName),
  ignored: Schema.Array(SectionName),
});
export type StatusPushResponse = Schema.Schema.Type<typeof StatusPushResponse>;

/** One stored section: the newest measurement the Worker has received for it. */
export const StatusSection = Schema.Struct({
  measured_at: EpochMillis,
  received_at: EpochMillis,
  schema: SchemaVersion,
  cli_version: Schema.String,
  data: Schema.Json,
});
export type StatusSection = Schema.Schema.Type<typeof StatusSection>;

export const MachineStatus = Schema.Struct({
  machine: Schema.String,
  sections: Schema.Record(Schema.String, StatusSection),
});
export type MachineStatus = Schema.Schema.Type<typeof MachineStatus>;

/*
 * Section payloads. Readers decode each section on its own, so one they cannot read shows as
 * newer than the reader instead of hiding the machine. States are open strings, never closed
 * literal sets, so a newer writer can add one without breaking an older reader.
 */

/** `machine`: what `outfitting-manager status` reports, plus how to reach the machine. */
export const MachineSection = Schema.Struct({
  /** `macos`, `linux`, `nixos` or `windows`. */
  platform: Schema.String,
  arch: Schema.String,
  /** Selected profile, `not selected`, or `invalid (<reason>)`. */
  profile: Schema.String,
  /** Whether the machine ID was chosen (config or environment) rather than derived. */
  machine_id_configured: Schema.Boolean,
  /** `local`, `remote` or `none`. */
  source_mode: Schema.String,
  /** Source checkout state, such as `clean`, `dirty` or `missing`. */
  checkout: Schema.String,
  /** The checkout's `git status --branch` line, such as `main...origin/main [behind 2]`. */
  branch: Schema.optionalKey(Schema.String),
  /** NixOS only: `managed`, `changed`, `unrecorded` or `unknown`. */
  nixos_system: Schema.optionalKey(Schema.String),
  /** NixOS only: when outfitting-manager last activated a system, in epoch milliseconds. */
  last_switch_at: Schema.optionalKey(EpochMillis),
  /** This machine's Tailscale name, for reaching it over SSH. */
  tailscale_name: Schema.optionalKey(Schema.String),
  /** Absolute path of the running outfitting-manager binary. */
  binary: Schema.String,
});
export type MachineSection = Schema.Schema.Type<typeof MachineSection>;

/** One backup job's latest local receipt. */
export const BackupJobStatus = Schema.Struct({
  job: Schema.String,
  /** Such as `accepted-changed`, `accepted-unchanged`, `failed`, `review-required`, `running`. */
  outcome: Schema.String,
  started_at: EpochMillis,
  finished_at: Schema.optionalKey(EpochMillis),
  accepted_at: Schema.optionalKey(EpochMillis),
  error: Schema.optionalKey(Schema.String),
});
export type BackupJobStatus = Schema.Schema.Type<typeof BackupJobStatus>;

export const BackupProfileStatus = Schema.Struct({
  profile: Schema.String,
  /** Jobs with a receipt; a job that never ran has none. */
  jobs: Schema.Array(BackupJobStatus),
  /** Why the profile's receipts could not be read. */
  error: Schema.optionalKey(Schema.String),
});
export type BackupProfileStatus = Schema.Schema.Type<typeof BackupProfileStatus>;

/** `backups`: every backup profile declared for this machine's platform. */
export const BackupsSection = Schema.Struct({
  profiles: Schema.Array(BackupProfileStatus),
});
export type BackupsSection = Schema.Schema.Type<typeof BackupsSection>;

/** Body of `GET /status`: every machine that has pushed a section, sorted by machine ID. */
export const StatusResponse = Schema.Struct({
  machines: Schema.Array(MachineStatus),
});
export type StatusResponse = Schema.Schema.Type<typeof StatusResponse>;
