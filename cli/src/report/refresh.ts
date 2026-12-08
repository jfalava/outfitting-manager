import { basename } from "node:path";

import { FLEET_MACHINE_ID, MachineSection } from "@outfitting/contract";
import type { FleetMachine } from "@outfitting/contract";
import { Option, Schema } from "effect";

import type { ManagerConfig } from "@/config/types";

/** Where a non-interactive shell may not look, but the CLI and the tools it runs live. */
const REMOTE_PATH = [
  "$HOME/.local/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "$HOME/.nix-profile/bin",
  "/etc/profiles/per-user/$USER/bin",
  "/nix/var/nix/profiles/default/bin",
  "/run/current-system/sw/bin",
  "$HOME/.bun/bin",
];

/** An absolute path that needs no quoting in a shell. */
const PLAIN_PATH = /^\/[\w./+-]+$/;

/**
 * An installed Windows build at a drive path that cmd, PowerShell and sh all run unquoted: no
 * spaces, quotes or characters any of them expands.
 */
const WINDOWS_BINARY = /^[A-Za-z]:\\(?:[\w.+-]+\\)*outfitting-manager[\w.+-]*\.exe$/i;

/** A hostname or `user@host`, which ssh cannot mistake for an option. */
const SSH_TARGET = /^(?:[\w.-]+@)?[\w][\w.-]*$/;

const decodeMachine = Schema.decodeUnknownOption(MachineSection);

export interface RefreshPlan {
  readonly target: string;
  /** The `ssh` arguments, ending with the remote command. */
  readonly args: ReadonlyArray<string>;
  /** Whether the remote command reads this machine's sync credentials from stdin. */
  readonly forwardCredentials: boolean;
}

/**
 * The binary to run on the remote machine: the one it last reported, when it is an
 * outfitting-manager build at a plain path, otherwise `outfitting-manager` from `PATH`.
 */
function remoteBinary(reported: string | undefined): string {
  return reported !== undefined &&
    PLAIN_PATH.test(reported) &&
    basename(reported).startsWith("outfitting-manager")
    ? reported
    : "outfitting-manager";
}

/**
 * The remote command for a machine that reported `windows`. Its sshd hands the command to the
 * configured default shell, and sessions get only the machine `PATH`, so it must name the
 * reported binary by its absolute path. A key-based session cannot read Credential Manager,
 * so the command also reads the sync credentials from stdin.
 */
function windowsCommand(machine: string, reported: string | undefined): string {
  if (reported === undefined || !WINDOWS_BINARY.test(reported)) {
    throw new Error(
      `Cannot refresh ${machine} over SSH: it reported the binary \`${reported ?? "(none)"}\`, and Windows needs an absolute outfitting-manager .exe path with no spaces. Run \`outfitting-manager report --push\` there from the installed CLI.`,
    );
  }
  return reported;
}

/**
 * How to ask `machine` to report over SSH: the target from `--target`, then `[fleet.targets]` in
 * config.toml, then the Tailscale name the machine reported. On Windows the remote command is the
 * reported binary's absolute path; elsewhere it runs under `/bin/sh` whatever the login shell is,
 * with the usual tool directories on `PATH`.
 */
export function planRefresh(
  entry: FleetMachine,
  config: Pick<ManagerConfig, "fleet">,
  options: { target?: string; refresh: boolean },
): RefreshPlan {
  const machine = Option.getOrUndefined(decodeMachine(entry.sections.machine?.data));
  const target = options.target ?? config.fleet?.targets[entry.machine] ?? machine?.tailscale_name;
  if (target === undefined) {
    throw new Error(
      `${entry.machine} has not reported a Tailscale name. Pass --target, or set [fleet.targets] in config.toml.`,
    );
  }
  if (!SSH_TARGET.test(target)) {
    throw new Error(`Refusing SSH target \`${target}\`: use a hostname or user@host.`);
  }
  const windows = machine?.platform === "windows";
  const report = [
    windows ? windowsCommand(entry.machine, machine?.binary) : remoteBinary(machine?.binary),
    "report",
    "--push",
  ];
  if (windows) {
    report.push("--credentials-stdin");
  }
  if (!options.refresh) {
    report.push("--no-refresh");
  }
  const script = `PATH="${REMOTE_PATH.join(":")}:$PATH"; export PATH; exec ${report.join(" ")}`;
  return {
    target,
    args: [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "--",
      target,
      windows ? report.join(" ") : `/bin/sh -c '${script}'`,
    ],
    forwardCredentials: windows,
  };
}

/** What `fleet refresh` prints before it connects. */
export const refreshingMessage = (machine: string, target: string) =>
  `Asking ${machine} to report over ssh ${target}…`;

/** Why `machine` cannot be refreshed, if it cannot. */
export function refuseRefresh(machine: string, fleet: ReadonlyArray<FleetMachine>) {
  if (machine === FLEET_MACHINE_ID) {
    return `${FLEET_MACHINE_ID} holds fleet-wide data and is not a machine.`;
  }
  if (!fleet.some((entry) => entry.machine === machine)) {
    const known = fleet.map((entry) => entry.machine).join(", ");
    return `${machine} has never reported${known === "" ? "" : `; known machines: ${known}`}.`;
  }
  return undefined;
}
