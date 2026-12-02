import { defineConfig } from "oxlint";

import { agentIgnores, base } from "../oxlint.config.ts";

// Object spread instead of oxlint `extends`: extends-based inheritance drops
// env/globals/overrides from the parent config.
// No direct `effect` dependency, so no Effect-specific rules.
export default defineConfig({
  ...base,
  ignorePatterns: [
    ...agentIgnores,
    "*.d.ts",
    "**/*.d.ts",
    "dist/**",
    ".astro/**",
    "**/*.astro",
    "*.mdx",
    "*.md",
    // Astro's compiler owns these .astro-importing barrels; the type-aware linter cannot
    // resolve their generated module declarations from a standalone TS run.
    "src/components.ts",
    "src/components/**/index.ts",
  ],
  env: { node: true, browser: true, es2022: true },
  globals: {
    Astro: "readonly",
    Fragment: "readonly",
  },
  rules: {
    ...base.rules,
  },
  overrides: [...(base.overrides ?? [])],
});
