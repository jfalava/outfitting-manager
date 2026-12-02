import { defineConfig } from "oxlint";

import { agentIgnores, antiSlopEffect, base } from "../oxlint.config.ts";

// Object spread instead of oxlint `extends`: extends-based inheritance drops
// env/globals/overrides from the parent config.
export default defineConfig({
  ...base,
  jsPlugins: [...(base.jsPlugins ?? []), antiSlopEffect.jsPlugin],
  env: {
    browser: true,
    es2024: true,
    node: true,
  },
  globals: {
    Bun: "readonly",
  },
  ignorePatterns: [...agentIgnores, "*.d.ts", "**/*.d.ts", "test/**"],
  rules: {
    ...base.rules,
    ...antiSlopEffect.rules,
    "no-console": "off",
    complexity: ["error", 12],
    "max-depth": ["error", 4],
    "max-statements": ["error", 40],
  },
});
