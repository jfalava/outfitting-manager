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
import type {
  BackupProfileStatus,
  FleetResponse,
  FontsComparison,
  NixComparison,
  NixInputBehind,
  OutdatedPackage,
} from "@outfitting/contract";
import { Option, Schema } from "effect";

import { ui } from "@/ui";

/** One machine's sections as `fleet` and `report` show them. */
export interface MachineView {
  machine: string;
  sections: Readonly<Record<string, { measured_at: number; data: Schema.Json }>>;
  /** The CLI that measured the machine section, when known. */
  cliVersion?: string;
  /** What `fleet` compared when it read, and why a comparison failed. */
  nix?: NixComparison | undefined;
  fonts?: FontsComparison | undefined;
  comparisonErrors?: Readonly<Record<string, string>>;
}

/** `just now`, `12m ago`, `5h ago`, `3d ago`. */
export function formatAge(milliseconds: number): string {
  const minutes = Math.floor(milliseconds / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** At most `limit` names, then how many more. */
function someNames(names: ReadonlyArray<string>, limit = 4): string {
  const shown = names.slice(0, limit).join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** One section's lines, given its decoded data, the machine view, and the time now. */
type SectionLines<A> = (data: A, view: MachineView, now: number) => string[];

function machineLines(section: MachineSection, _view: MachineView, now: number): string[] {
  const checkout = [`Checkout: ${section.checkout}`, section.branch].filter(Boolean).join(" · ");
  const lines = [ui.muted(`  ${checkout}`)];
  if (section.nixos_system !== undefined) {
    const switched =
      section.last_switch_at === undefined
        ? ""
        : ` · switched ${formatAge(now - section.last_switch_at)}`;
    const line = `  NixOS system: ${section.nixos_system}${switched}`;
    lines.push(section.nixos_system === "managed" ? ui.muted(line) : ui.warning(line.trim()));
  }
  return lines;
}

function backupProfileLine(profile: BackupProfileStatus, now: number): string {
  if (profile.error !== undefined) {
    return ui.warning(`Backups ${profile.profile}: unreadable (${profile.error})`);
  }
  if (profile.jobs.length === 0) {
    return ui.muted(`  Backups ${profile.profile}: no job has run yet`);
  }
  const problems = profile.jobs.filter((job) => !job.outcome.startsWith("accepted"));
  const accepted = profile.jobs.flatMap((job) =>
    job.accepted_at === undefined ? [] : [job.accepted_at],
  );
  const last =
    accepted.length === 0 ? "" : ` · last accepted ${formatAge(now - Math.max(...accepted))}`;
  if (problems.length === 0) {
    return ui.muted(`  Backups ${profile.profile}: ${profile.jobs.length} ok${last}`);
  }
  const details = problems
    .map((job) =>
      job.error === undefined
        ? `${job.job} ${job.outcome}`
        : `${job.job} ${job.outcome}: ${job.error}`,
    )
    .join("; ");
  return ui.warning(`Backups ${profile.profile}: ${details}${last}`);
}

const backupsLines: SectionLines<BackupsSection> = (section, _view, now) =>
  section.profiles.map((profile) => backupProfileLine(profile, now));

/** `2 need a restart: Rex, amp`, `reboot required`, both, or `undefined` for nothing to do. */
export function restartsSummary(section: RestartsSection): string | undefined {
  const names = section.programs.filter((program) => program.pid !== undefined);
  const parts = [
    section.reboot_required ? "reboot required" : undefined,
    names.length === 0
      ? undefined
      : `${names.length} need${names.length === 1 ? "s" : ""} a restart: ${someNames(names.map((program) => program.name))}`,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/** The `restarts` lines, also printed after a command that left programs on old code. */
export function formatRestarts(section: RestartsSection): string[] {
  const summary = restartsSummary(section);
  // Without root or an elevated administrator, other users' processes and services stay unread.
  const scope =
    section.all_users === false
      ? " (your processes only; system services need sudo or an elevated administrator)"
      : "";
  if (summary === undefined) {
    return [ui.muted(`  Restarts: none needed${scope}`)];
  }
  return [
    ui.warning(`Restarts: ${summary}${scope}`),
    ...section.programs.map((program) => {
      const pid = program.pid === undefined ? "" : ` (pid ${program.pid})`;
      const versions =
        program.running === undefined || program.installed === undefined
          ? ""
          : `${program.running} running, ${program.installed} installed · `;
      return ui.muted(`    ${program.name}${pid}: ${versions}${program.reason}`);
    }),
  ];
}

/** `nixpkgs 3d`: how much older the locked revision is than the newest one. */
function inputLag(input: NixInputBehind): string {
  if (input.locked_modified === undefined || input.newest_modified === undefined) {
    return input.input;
  }
  const days = Math.floor((input.newest_modified - input.locked_modified) / 86_400);
  return days > 0 ? `${input.input} ${days}d` : input.input;
}

function nixComparisonLine(comparison: NixComparison): string {
  if (comparison.missing.length > 0) {
    return ui.warning(
      `Nix: different flake; its lock lacks ${someNames(comparison.missing)} from the newest lock`,
    );
  }
  const ahead =
    comparison.ahead.length === 0
      ? ""
      : `${comparison.ahead.length} newer than the newest lock (${someNames(comparison.ahead)})`;
  if (comparison.behind.length === 0) {
    return ui.muted(
      ahead === ""
        ? `  Nix: all ${comparison.inputs} inputs match the newest lock`
        : `  Nix: ${ahead}; none behind`,
    );
  }
  const behind = `Nix: ${comparison.behind.length} of ${comparison.inputs} inputs behind the newest lock (${someNames(comparison.behind.map(inputLag))})`;
  return ui.warning(ahead === "" ? behind : `${behind}; ${ahead}`);
}

const nixLines: SectionLines<NixSection> = (section, view) => {
  const error = view.comparisonErrors?.nix;
  if (error !== undefined) {
    return [ui.warning(`Nix: ${error}`)];
  }
  if (view.nix !== undefined) {
    return [nixComparisonLine(view.nix)];
  }
  const pushed = section.newest_lock_pushed ? " · pushed the newest lock" : "";
  return [ui.muted(`  Nix: ${section.flake} flake${pushed}; \`fleet show\` compares its lock`)];
};

const configLines: SectionLines<ConfigSection> = (section) => {
  const upstream = section.upstream ?? "its upstream";
  const dirty = section.applied_dirty === true ? " (applied with uncommitted changes)" : "";
  const lines =
    section.applied_revision === undefined
      ? [ui.muted("  Config: no switch recorded yet")]
      : section.behind === undefined
        ? []
        : section.behind === 0
          ? [ui.muted(`  Config: up to date with ${upstream}${dirty}`)]
          : [
              ui.warning(
                `Config: ${plural(section.behind, "commit")} behind ${upstream}${dirty}: ${someNames(
                  section.commits.map((commit) => commit.subject),
                  3,
                )}`,
              ),
            ];
  return section.error === undefined ? lines : [...lines, ui.warning(`Config: ${section.error}`)];
};

function outdatedLine(
  label: string,
  packages: ReadonlyArray<OutdatedPackage>,
  note?: string,
): string {
  const suffix = note === undefined ? "" : ` · ${note}`;
  if (packages.length === 0) {
    return ui.muted(`  ${label}: up to date${suffix}`);
  }
  const names = packages.map((pkg) => `${pkg.name} ${pkg.installed} → ${pkg.latest}`);
  return ui.warning(`${label}: ${packages.length} outdated (${someNames(names, 3)})${suffix}`);
}

const brewLines: SectionLines<BrewSection> = (section) => [
  outdatedLine("Homebrew", [...section.formulae, ...section.casks]),
];

const wingetLines: SectionLines<WingetSection> = (section) => [
  outdatedLine(
    "WinGet",
    section.packages,
    section.unknown_version === 0 ? undefined : `${section.unknown_version} of unknown version`,
  ),
];

const scoopLines: SectionLines<ScoopSection> = (section) => [
  outdatedLine("Scoop", section.packages),
];

const bunLines: SectionLines<BunSection> = (section) => [
  outdatedLine("Bun globals", section.packages),
];

const fontsLines: SectionLines<FontsSection> = (section, view) => {
  const error = view.comparisonErrors?.fonts;
  if (error !== undefined) {
    return [ui.warning(`Fonts: ${error}`)];
  }
  const comparison = view.fonts;
  if (comparison === undefined) {
    return [ui.muted(`  Fonts: ${plural(section.postscript_names.length, "font")} installed`)];
  }
  if (comparison.missing.length === 0) {
    return [ui.muted(`  Fonts: all ${comparison.faces} private faces installed`)];
  }
  return [
    ui.warning(
      `Fonts: ${comparison.missing.length} of ${comparison.faces} private faces missing (${someNames(comparison.missing)})`,
    ),
  ];
};

/** Decode a section's data, then format it. */
const shown =
  <A, I>(schema: Schema.Codec<A, I>, lines: SectionLines<A>) =>
  (data: Schema.Json, view: MachineView, now: number) =>
    Option.map(Schema.decodeUnknownOption(schema)(data), (decoded) => lines(decoded, view, now));

/** Sections in the order they are shown; the machine section comes first, in the heading. */
const SECTION_LINES = [
  ["machine", shown(MachineSection, machineLines)],
  ["restarts", shown(RestartsSection, formatRestarts)],
  ["backups", shown(BackupsSection, backupsLines)],
  ["nix", shown(NixSection, nixLines)],
  ["config", shown(ConfigSection, configLines)],
  ["brew", shown(BrewSection, brewLines)],
  ["winget", shown(WingetSection, wingetLines)],
  ["scoop", shown(ScoopSection, scoopLines)],
  ["bun", shown(BunSection, bunLines)],
  ["fonts", shown(FontsSection, fontsLines)],
] as const;

function headingLine(view: MachineView, now: number): string {
  const seen = view.sections.machine?.measured_at;
  const machine = Option.getOrUndefined(
    Schema.decodeUnknownOption(MachineSection)(view.sections.machine?.data),
  );
  const about = [
    machine === undefined ? undefined : `${machine.platform} ${machine.arch}`,
    view.cliVersion === undefined ? undefined : `CLI ${view.cliVersion}`,
    seen === undefined ? undefined : `seen ${formatAge(now - seen)}`,
  ].filter((part) => part !== undefined);
  return about.length === 0
    ? ui.heading(view.machine)
    : `${ui.heading(view.machine)}${ui.muted(` (${about.join(" · ")})`)}`;
}

/** Sections measured within this of the machine section share its age in the heading. */
const SAME_MEASUREMENT_MS = 60_000;

/** Mark a section's first line with its age when it was measured apart from the machine section. */
function withAge(lines: string[], measuredAt: number, view: MachineView, now: number): string[] {
  const [first, ...rest] = lines;
  const machineAt = view.sections.machine?.measured_at;
  if (
    first === undefined ||
    (machineAt !== undefined && Math.abs(measuredAt - machineAt) < SAME_MEASUREMENT_MS)
  ) {
    return lines;
  }
  return [`${first}${ui.muted(` · ${formatAge(now - measuredAt)}`)}`, ...rest];
}

/** The lines for one machine: a heading, then one or more lines per section it knows. */
export function formatMachineView(view: MachineView, now: number): string[] {
  const known = new Set<string>(SECTION_LINES.map(([name]) => name));
  const lines = [headingLine(view, now)];
  const unreadable = Object.keys(view.sections).filter((name) => !known.has(name));
  for (const [name, format] of SECTION_LINES) {
    const section = view.sections[name];
    if (section === undefined) {
      continue;
    }
    const formatted = format(section.data, view, now);
    if (Option.isNone(formatted)) {
      unreadable.push(name);
      continue;
    }
    lines.push(...withAge(formatted.value, section.measured_at, view, now));
  }
  // A section this CLI cannot decode came from a newer one; show that instead of hiding it.
  if (unreadable.length > 0) {
    lines.push(ui.muted(`  Newer than this CLI: ${unreadable.toSorted().join(", ")}`));
  }
  return lines;
}

/** What `fleet` prints: one block per machine, or how to get the first report. */
export function formatFleet(fleet: FleetResponse, now: number): string {
  if (fleet.machines.length === 0) {
    return ui.muted(
      "No machine has reported its status yet. Run 'outfitting-manager report --push' on each machine.",
    );
  }
  return fleet.machines
    .map((machine) =>
      formatMachineView(
        {
          machine: machine.machine,
          sections: machine.sections,
          cliVersion: machine.sections.machine?.cli_version,
          nix: machine.nix,
          fonts: machine.fonts,
          comparisonErrors: machine.comparison_errors,
        },
        now,
      ).join("\n"),
    )
    .join("\n\n");
}
