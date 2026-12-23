import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Keeps tests out of the real ~/.local/state, where Worker writes create this machine's
 * fingerprint. Each run has its own directory, which the workers inherit, so runs by different
 * users never share one. Tests that need their own state directory stub it.
 */
export default async function setup() {
  const state = await mkdtemp(join(tmpdir(), "outfitting-cli-state-"));
  process.env["XDG_STATE_HOME"] = state;
  return () => rm(state, { recursive: true, force: true });
}
