import { Schema } from "effect";

import { Sha256 } from "./literals";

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

/**
 * Body of `DELETE /machines/{machine}`: the hash of each lockfile kind's current version, by kind,
 * as the caller last read them. The Worker deletes nothing when the machine's current lockfiles
 * differ, so a push the caller has not seen is never lost.
 */
export const DeleteMachineBody = Schema.Struct({
  heads: Schema.Record(Schema.String, Sha256),
});
export type DeleteMachineBody = Schema.Schema.Type<typeof DeleteMachineBody>;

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

/**
 * `nix`: the machine builds from a Nix flake, so `fleet` compares the lock it stores in the Worker
 * under `lock_kind` with the newest lock under the `outfitting` machine.
 */
export const NixSection = Schema.Struct({
  /** `nixos`, `macos` (nix-darwin) or `home-manager`. */
  flake: Schema.String,
  lock_kind: Schema.String,
  /** Whether this measurement also built the newest lock and pushed it for the whole fleet. */
  newest_lock_pushed: Schema.Boolean,
});
export type NixSection = Schema.Schema.Type<typeof NixSection>;

/** One commit the machine has not applied yet. */
export const ConfigCommit = Schema.Struct({
  sha: Schema.String,
  subject: Schema.String,
  committed_at: EpochMillis,
});
export type ConfigCommit = Schema.Schema.Type<typeof ConfigCommit>;

/** `config`: commits in the local source checkout's upstream that the last switch did not apply. */
export const ConfigSection = Schema.Struct({
  /** Upstream branch the checkout tracks, such as `origin/main`. */
  upstream: Schema.optionalKey(Schema.String),
  /** Revision the last successful switch or apply used, when one was recorded. */
  applied_revision: Schema.optionalKey(Schema.String),
  applied_at: Schema.optionalKey(EpochMillis),
  /** Whether the checkout had uncommitted changes when it was applied. */
  applied_dirty: Schema.optionalKey(Schema.Boolean),
  /** Commits from the applied revision to the upstream branch, when both are known. */
  behind: Schema.optionalKey(Schema.Int),
  /** The newest of those commits, at most 20. */
  commits: Schema.Array(ConfigCommit),
  /** Whether this measurement fetched the upstream branch first. */
  fetched: Schema.Boolean,
  /**
   * What went wrong, such as a failed fetch (the count then uses the last fetched upstream) or an
   * applied revision Git no longer has.
   */
  error: Schema.optionalKey(Schema.String),
});
export type ConfigSection = Schema.Schema.Type<typeof ConfigSection>;

/** One outdated package: what is installed and what is available. */
export const OutdatedPackage = Schema.Struct({
  name: Schema.String,
  installed: Schema.String,
  latest: Schema.String,
  /** Homebrew and Scoop only: whether the package is pinned (held, in Scoop's words). */
  pinned: Schema.optionalKey(Schema.Boolean),
});
export type OutdatedPackage = Schema.Schema.Type<typeof OutdatedPackage>;

/** `brew`: what `brew outdated` reports. */
export const BrewSection = Schema.Struct({
  formulae: Schema.Array(OutdatedPackage),
  casks: Schema.Array(OutdatedPackage),
  /** Whether `brew update` refreshed Homebrew's metadata first. */
  fetched: Schema.Boolean,
});
export type BrewSection = Schema.Schema.Type<typeof BrewSection>;

/** `bun`: globally installed Bun packages with a newer release. */
export const BunSection = Schema.Struct({
  packages: Schema.Array(OutdatedPackage),
});
export type BunSection = Schema.Schema.Type<typeof BunSection>;

/** `winget`: WinGet packages with a newer version, as `winget upgrade` lists them. */
export const WingetSection = Schema.Struct({
  /** By package ID, such as `Git.Git`. */
  packages: Schema.Array(OutdatedPackage),
  /**
   * Installed packages in a WinGet source whose installed version WinGet cannot read, so it cannot
   * tell whether they are outdated; `winget upgrade` leaves them out unless `--include-unknown`.
   */
  unknown_version: Schema.Int,
  /** Whether `winget source update` refreshed the sources first. */
  fetched: Schema.Boolean,
});
export type WingetSection = Schema.Schema.Type<typeof WingetSection>;

/** `scoop`: Scoop apps whose bucket has a newer version, as `scoop status` lists them. */
export const ScoopSection = Schema.Struct({
  packages: Schema.Array(OutdatedPackage),
  /** Whether `scoop update` refreshed Scoop and its buckets first. */
  fetched: Schema.Boolean,
});
export type ScoopSection = Schema.Schema.Type<typeof ScoopSection>;

/**
 * `fonts`: the fonts installed on this machine, by PostScript name, which `fleet` compares with the
 * private-fonts inventory. Names, not file paths, because installers have used different layouts.
 */
export const FontsSection = Schema.Struct({
  /** Directories searched, such as `/Library/Fonts`. */
  directories: Schema.Array(Schema.String),
  postscript_names: Schema.Array(Schema.String),
  /** Font files whose names could not be read. */
  unreadable: Schema.Int,
});
export type FontsSection = Schema.Schema.Type<typeof FontsSection>;

/** One program still running code that an update replaced. */
export const RestartProgram = Schema.Struct({
  /** The app's name, such as `Rex`, or the executable's file name. */
  name: Schema.String,
  /** Absent for something no process restart fixes, such as the running kernel. */
  pid: Schema.optionalKey(Schema.Int),
  /** The app bundle or executable. */
  path: Schema.optionalKey(Schema.String),
  /** The version or build the process started with, and the one installed now, when known. */
  running: Schema.optionalKey(Schema.String),
  installed: Schema.optionalKey(Schema.String),
  /** Why it needs a restart, such as `program file replaced since start`. */
  reason: Schema.String,
});
export type RestartProgram = Schema.Schema.Type<typeof RestartProgram>;

/** `restarts`: programs to restart after an update, and whether the machine needs a reboot. */
export const RestartsSection = Schema.Struct({
  /** Absent on platforms with no reliable reboot signal, such as macOS. */
  reboot_required: Schema.optionalKey(Schema.Boolean),
  /**
   * Linux and Windows: whether every user's processes, system services included, were checked,
   * which needs root or `sudo` without a password on Linux and an elevated administrator on
   * Windows. Absent where only this user's can be, such as macOS.
   */
  all_users: Schema.optionalKey(Schema.Boolean),
  programs: Schema.Array(RestartProgram),
});
export type RestartsSection = Schema.Schema.Type<typeof RestartsSection>;

/** Body of `GET /status`: every machine that has pushed a section, sorted by machine ID. */
export const StatusResponse = Schema.Struct({
  machines: Schema.Array(MachineStatus),
});
export type StatusResponse = Schema.Schema.Type<typeof StatusResponse>;

/** A root flake input whose locked revision differs from the newest lock's. */
export const NixInputBehind = Schema.Struct({
  input: Schema.String,
  /** Locked revision, or the NAR hash for inputs without one. */
  locked: Schema.String,
  newest: Schema.String,
  /** Seconds since the epoch, as `lastModified` in flake.lock. */
  locked_modified: Schema.optionalKey(Schema.Int),
  newest_modified: Schema.optionalKey(Schema.Int),
});
export type NixInputBehind = Schema.Schema.Type<typeof NixInputBehind>;

/** A machine's stored Nix lock compared with the newest one. */
export const NixComparison = Schema.Struct({
  /** Root inputs in the newest lock. */
  inputs: Schema.Int,
  /** Inputs whose newest pin is later, or whose pins differ with no dates to tell which is. */
  behind: Schema.Array(NixInputBehind),
  /** Inputs pinned later than in the newest lock: this machine updated after it was built. */
  ahead: Schema.Array(Schema.String),
  /** Root inputs the newest lock has and the machine's lock lacks, a sign of a different flake. */
  missing: Schema.Array(Schema.String),
  /** Root inputs only the machine's lock has. */
  extra: Schema.Array(Schema.String),
});
export type NixComparison = Schema.Schema.Type<typeof NixComparison>;

/** A machine's installed private fonts compared with the published inventory. */
export const FontsComparison = Schema.Struct({
  /** Faces in the inventory. */
  faces: Schema.Int,
  /** PostScript names of inventory faces not installed, such as `Inter-Bold`. */
  missing: Schema.Array(Schema.String),
});
export type FontsComparison = Schema.Schema.Type<typeof FontsComparison>;

/** One machine in `fleet --json`: what it pushed, plus what `fleet` compared at read time. */
export const FleetMachine = Schema.Struct({
  machine: Schema.String,
  sections: Schema.Record(Schema.String, StatusSection),
  nix: Schema.optionalKey(NixComparison),
  fonts: Schema.optionalKey(FontsComparison),
  /** Why a comparison could not be made, such as a missing lock, by comparison name. */
  comparison_errors: Schema.Record(Schema.String, Schema.String),
});
export type FleetMachine = Schema.Schema.Type<typeof FleetMachine>;

/** Output of `outfitting-manager fleet --json`, which apps read. */
export const FleetResponse = Schema.Struct({
  machines: Schema.Array(FleetMachine),
});
export type FleetResponse = Schema.Schema.Type<typeof FleetResponse>;
