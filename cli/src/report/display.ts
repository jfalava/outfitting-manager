import { BackupsSection, MachineSection } from "@outfitting/contract";
import type { BackupProfileStatus, StatusResponse } from "@outfitting/contract";
import { Option, Schema } from "effect";

import { ui } from "@/ui";

/** One machine's sections as `fleet` and `report` show them. */
export interface MachineView {
  machine: string;
  sections: Readonly<Record<string, { measured_at: number; data: Schema.Json }>>;
  /** The CLI that measured the machine section, when known. */
  cliVersion?: string;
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

const decodeMachine = Schema.decodeUnknownOption(MachineSection);
const decodeBackups = Schema.decodeUnknownOption(BackupsSection);

function machineLines(section: MachineSection, now: number): string[] {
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

function headingLine(view: MachineView, machine: MachineSection | undefined, now: number): string {
  const seen = view.sections.machine?.measured_at;
  const about = [
    machine === undefined ? undefined : `${machine.platform} ${machine.arch}`,
    view.cliVersion === undefined ? undefined : `CLI ${view.cliVersion}`,
    seen === undefined ? undefined : `seen ${formatAge(now - seen)}`,
  ].filter((part) => part !== undefined);
  return about.length === 0
    ? ui.heading(view.machine)
    : `${ui.heading(view.machine)}${ui.muted(` (${about.join(" · ")})`)}`;
}

/** The lines for one machine: a heading, then one or more lines per section it knows. */
export function formatMachineView(view: MachineView, now: number): string[] {
  const { machine: machineSection, backups: backupsSection, ...others } = view.sections;
  const machine = Option.getOrUndefined(decodeMachine(machineSection?.data));
  const backups = Option.getOrUndefined(decodeBackups(backupsSection?.data));
  const lines = [
    headingLine(view, machine, now),
    ...(machine === undefined ? [] : machineLines(machine, now)),
    ...(backups?.profiles.map((profile) => backupProfileLine(profile, now)) ?? []),
  ];
  // A section this CLI cannot decode came from a newer one; show that instead of hiding it.
  const unreadable = [
    ...(machineSection !== undefined && machine === undefined ? ["machine"] : []),
    ...(backupsSection !== undefined && backups === undefined ? ["backups"] : []),
    ...Object.keys(others),
  ];
  if (unreadable.length > 0) {
    lines.push(ui.muted(`  Newer than this CLI: ${unreadable.toSorted().join(", ")}`));
  }
  return lines;
}

/** What `fleet` prints: one block per machine, or how to get the first report. */
export function formatFleet(fleet: StatusResponse, now: number): string {
  if (fleet.machines.length === 0) {
    return ui.muted(
      "No machine has reported its status yet. Run 'outfitting-manager report --push' on each machine.",
    );
  }
  return fleet.machines
    .map(({ machine, sections }) =>
      formatMachineView({ machine, sections, cliVersion: sections.machine?.cli_version }, now).join(
        "\n",
      ),
    )
    .join("\n\n");
}
