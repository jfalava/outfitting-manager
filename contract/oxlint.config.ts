import { defineConfig } from "oxlint";

import { agentIgnores, antiSlopEffect, base } from "../oxlint.config.ts";

// Object spread instead of oxlint `extends`: extends-based inheritance drops
// env/globals/overrides from the parent config.
export default defineConfig({
  ...base,
  jsPlugins: [...(base.jsPlugins ?? []), antiSlopEffect.jsPlugin],
  env: {
    es2024: true,
    node: true,
  },
  globals: {
    console: "readonly",
  },
  ignorePatterns: [...agentIgnores, "*.d.ts", "**/*.d.ts"],
  rules: {
    ...base.rules,
    ...antiSlopEffect.rules,
    complexity: ["error", 6],
    "max-depth": ["error", 2],
    "max-statements": ["error", 12],
  },
  overrides: [
    ...(base.overrides ?? []),
    {
      // JSON boundary predicates are the only place `unknown`/`typeof` are allowed.
      files: ["src/json.ts"],
      rules: {
        "anti-slop/no-unknown-parameters": "off",
        "anti-slop/no-runtime-typeof": "off",
        complexity: "off",
      },
    },
    {
      files: ["test/**/*.ts"],
      rules: {
        complexity: "off",
        "max-depth": "off",
        "max-statements": "off",
      },
    },
  ],
});
