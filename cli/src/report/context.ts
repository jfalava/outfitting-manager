import type { ManagerConfig } from "@/config/types";
import type { HostPlatform } from "@/platform";
import type { runCommand, which } from "@/process";

/** What a section measurement reads: this machine, its config, and how to run tools. */
export interface MeasureContext {
  readonly platform: HostPlatform;
  readonly config: ManagerConfig;
  /**
   * Refresh remote metadata first: `brew update`, `git fetch`, and the newest Nix lock. Only a
   * report someone asked for does this; automatic reports read what is already on the machine.
   */
  readonly refresh: boolean;
  /**
   * Write fleet-wide data to the Worker while measuring: with `refresh`, the newest Nix lock. Only
   * `report --push` does this; a plain `report` never writes anywhere remote.
   */
  readonly publish: boolean;
  readonly run: typeof runCommand;
  readonly which: typeof which;
}
