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
function windowsCommand(machine: string, reported: string, flags: string): string {
  if (!WINDOWS_BINARY.test(reported)) {
    throw new Error(
      `Cannot refresh ${machine} over SSH: it reported the binary \`${reported}\`, and Windows needs an absolute outfitting-manager .exe path with no spaces. Run \`outfitting-manager report --push\` there from the installed CLI.`,
    );
  }
  return `${reported} report --push --credentials-stdin${flags}`;
}

/**
 * The command `machine` runs over SSH. Elsewhere than Windows it runs under `/bin/sh` whatever
 * the login shell is, with the usual tool directories on `PATH`.
 */
function remoteCommand(
  entry: FleetMachine,
  machine: MachineSection | undefined,
  refresh: boolean,
): string {
  const flags = refresh ? "" : " --no-refresh";
  if (machine?.platform === "windows") {
    return windowsCommand(entry.machine, machine.binary, flags);
  }
  const report = `${remoteBinary(machine?.binary)} report --push${flags}`;
  return `/bin/sh -c 'PATH="${REMOTE_PATH.join(":")}:$PATH"; export PATH; exec ${report}'`;
}

/**
 * How to ask `machine` to report over SSH: the target from `--target`, then `[fleet.targets]` in
 * config.toml, then the Tailscale name the machine reported.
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
  return {
    target,
    args: [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "--",
      target,
      remoteCommand(entry, machine, options.refresh),
    ],
    forwardCredentials: machine?.platform === "windows",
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
