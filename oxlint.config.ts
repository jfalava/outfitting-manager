import cloudflare from "@cloudflare/oxlint-config";
import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "oxlint";
import type { DummyRule, DummyRuleMap, OxlintConfig } from "oxlint";

// The anti-slop rules the preset does not carry (tools/oxlint/anti-slop/UPSTREAM.md). Absolute
// specifiers, as the preset uses, resolve the same from every workspace config.
const antiSlop = new URL("./tools/oxlint/anti-slop/", import.meta.url).pathname;

const antiSlopRules: DummyRuleMap = {
  "anti-slop/no-module-mocking": "error",
  "anti-slop/no-runtime-typeof": "error",
  "anti-slop/no-shape-in-symbol-names": "error",
  "anti-slop/no-unknown-parameters": "error",
  "anti-slop/require-safety-comment-for-type-assertion": "error",
};

// Workspaces with a direct `effect` dependency add this plugin and its rules.
export const antiSlopEffect = {
  jsPlugin: { name: "anti-slop-effect", specifier: `${antiSlop}effect/index.ts` },
  rules: {
    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    // Pending, as the preset rules below: 28 findings in cli.
    "anti-slop-effect/prefer-effect-match": "off",
  } satisfies DummyRuleMap,
};

// Agent-tool directories can appear anywhere; never lint them as source.
// Patterns resolve relative to each consuming config's directory.
export const agentIgnores = [
  ".agent/**",
  ".agents/**",
  ".claude/**",
  ".codex/**",
  ".continue/**",
  ".cursor/**",
  ".gemini/**",
  ".opencode/**",
  ".pi/**",
  ".roo/**",
  ".windsurf/**",
];

const builtinRules: DummyRuleMap = {
  "typescript/no-explicit-any": "error",
  "typescript/no-unsafe-assignment": "error",
  "typescript/no-unsafe-call": "error",
  "typescript/no-unsafe-member-access": "error",
  "typescript/no-unsafe-return": "error",
  "typescript/no-implied-eval": "error",
  "typescript/no-unsafe-type-assertion": "off",
  "typescript/no-unnecessary-type-assertion": "off",
  // Off as before the preset; not widened yet.
  "typescript/no-non-null-assertion": "off",
  // Taste: `T[]` and `Array<T>` are both fine.
  "typescript/array-type": "off",
  // anti-slop/no-unknown-parameters only accepts an unparsed `cause`, so catch callbacks keep
  // that name.
  "unicorn/catch-error-name": "off",
  // Effect idioms: `import * as Schema`, Data.TaggedError classes checked with instanceof, and
  // generator callbacks declared next to their Effect.gen.
  "import/no-namespace": "off",
  "@nkzw/no-instanceof": "off",
  "unicorn/consistent-function-scoping": "off",
  "array-callback-return": "off",
  // Contradicts effecttsgo/missing-return-yield-star (`return yield* failure` in
  // generators); exhaustive switches and return types are already checked by tsrs.
  "typescript/consistent-return": "off",
  "no-unused-vars": [
    "error",
    {
      vars: "all",
      args: "after-used",
      caughtErrors: "all",
      ignoreRestSiblings: false,
      varsIgnorePattern: "^_",
      argsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    },
  ],
  "no-undef": "error",
  "no-unreachable": "error",
  "no-dupe-keys": "error",
  "no-dupe-class-members": "error",
  "no-fallthrough": "error",
  // Type imports stay separate, as consistent-type-specifier-style requires.
  "no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
  "no-eval": "error",
  "no-debugger": "error",
  "no-console": [
    "error",
    {
      allow: ["warn", "error"],
    },
  ],
  "no-with": "error",
  "no-proto": "error",
  "no-new-wrappers": "error",
  "no-iterator": "error",
  "no-labels": "error",
  "no-var": "error",
  "no-param-reassign": "error",
  "no-extend-native": "error",
  "no-func-assign": "error",
  "no-empty-function": "error",
  "no-extra-bind": "error",
  "no-useless-constructor": "error",
  "no-unused-expressions": "error",
  eqeqeq: [
    "error",
    "always",
    {
      null: "ignore",
    },
  ],
  curly: ["error", "all"],
  "no-implicit-coercion": [
    "error",
    {
      boolean: true,
      number: true,
      string: true,
      disallowTemplateShorthand: true,
    },
  ],
  "prefer-const": [
    "error",
    {
      destructuring: "all",
    },
  ],
  complexity: ["error", 12],
  "max-depth": ["error", 4],
  "max-params": ["error", 4],
  "max-statements": ["error", 20],
  "import/no-duplicates": "error",
  "import/no-mutable-exports": "error",
  "import/no-cycle": "error",
  "import/no-self-import": "error",
};

// @cloudflare/oxlint-config without its root-only options, which the default export adds.
const { options: presetOptions, ...preset } = cloudflare;

const plugins: NonNullable<OxlintConfig["plugins"]> = [
  ...(preset.plugins ?? []),
  ...(recommended.plugins ?? []),
  "eslint",
  "react",
  "typescript",
  "unicorn",
  "oxc",
  "import",
  "promise",
];

// @cloudflare/oxlint-config rules that fail today, with their finding counts.
// Off until each is fixed or kept off with a reason (its migrate-oxlint-config skill).
const pendingRules: DummyRuleMap = {
  "anti-slop/require-safety-comment-for-type-assertion": "off", // 31 (new to this repo)
  "import/consistent-type-specifier-style": "off", // 124
  "no-empty": "off", // 1
  "object-shorthand": "off", // 1
  "quality/no-array-filter-map": "off", // 4
  "quality/no-known-value-widening": "off", // 4
  "quality/no-unknown-returns": "off", // 2
  "typescript/consistent-type-imports": "off", // 5
  "typescript/no-import-type-side-effects": "off", // 1
  "typescript/no-misused-promises": "off", // 3
  "typescript/return-await": "off", // 1
  "typescript/use-unknown-in-catch-callback-variable": "off", // 1
  "unicorn/numeric-separators-style": "off", // 23
  "unicorn/prefer-at": "off", // 2
  "unicorn/prefer-dom-node-append": "off", // 6
  "unicorn/prefer-string-raw": "off", // 7
  "unicorn/prefer-string-replace-all": "off", // 17
  "vitest/require-to-throw-message": "off", // 1
};

const rules: DummyRuleMap = {
  ...preset.rules,
  ...recommended.rules,
  ...builtinRules,
  ...antiSlopRules,
  ...pendingRules,
};

// The preset relaxes these in test files; tests stay as strict as the rest of the code.
const testStrictRules = [
  "typescript/no-explicit-any",
  "typescript/no-non-null-assertion",
  "typescript/no-unsafe-argument",
  "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-member-access",
  "typescript/only-throw-error",
].map((rule): [string, DummyRule] => [rule, rules[rule] ?? "off"]);

// Shared application base for workspace configs: @cloudflare/oxlint-config, the
// @effect/tsgo preset and this repo's rules, which win where they overlap.
// Root-only options stay on the default export below so they do not propagate
// through workspace imports.
export const base = defineConfig({
  ...preset,
  plugins: plugins.filter((plugin, index) => plugins.indexOf(plugin) === index),
  categories: {
    correctness: "error",
    suspicious: "warn",
  },
  env: {
    node: true,
    browser: false,
    es2022: true,
  },
  jsPlugins: [...(preset.jsPlugins ?? []), { name: "anti-slop", specifier: `${antiSlop}index.ts` }],
  rules,
  // The anti-slop remainder is vendored; lint it where it comes from.
  ignorePatterns: [...preset.ignorePatterns, "tools/**"],
  overrides: [
    ...(preset.overrides ?? []),
    {
      files: [
        "**/*.{test,spec,integration,e2e}.{ts,tsx,mts,cts}",
        "**/__tests__/**/*.{ts,tsx,mts,cts}",
      ],
      rules: {
        ...Object.fromEntries(testStrictRules),
        // A correctness rule, so it ran in tests before the preset turned it off there.
        "typescript/unbound-method": "error",
      },
    },
  ],
});

export default defineConfig({
  ...base,
  options: {
    ...presetOptions,
    typeAware: true,
    typeCheck: true,
  },
});
