import { defineConfig } from "oxlint";

import { agentIgnores, base } from "../oxlint.config.ts";

// Object spread instead of oxlint `extends`: extends-based inheritance drops
// env/globals/overrides from the parent config.
export default defineConfig({
  ...base,
  globals: {
    Bun: "readonly",
  },
  ignorePatterns: [...agentIgnores, "*.d.ts", "**/*.d.ts", "test/**"],
  rules: base.rules,
});
