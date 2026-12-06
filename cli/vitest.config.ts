import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    // Keep tests out of the real ~/.local/state, where Worker writes create this machine's
    // fingerprint. Tests that need their own state directory stub it.
    env: { XDG_STATE_HOME: join(tmpdir(), "outfitting-cli-test-state") },
  },
});
