# anti-slop remainder

- Source: https://github.com/dmmulroy/anti-slop at `63dbb09` (2026-11-20), `skills/install-anti-slop/assets/anti-slop/`. Its rule files are identical to `13909c9`.
- Only the rules that `@cloudflare/oxlint-config` does not carry are vendored, unchanged:
  - `anti-slop`: `no-module-mocking`, `no-runtime-typeof`, `no-shape-in-symbol-names`, `no-unknown-parameters`, `require-safety-comment-for-type-assertion`, with `shared/function-parameters.ts` and `shared/scope.ts`.
  - `anti-slop-effect`: all five rules and `effect/shared/tagged-values.ts`. `effect/index.ts` is upstream's.
- `index.ts` is upstream's with the other rules removed. The other twelve generic rules are in the preset as `quality/*`; `require-readable-spacing` is not kept.
- This directory is the same in every repo that follows the TypeScript scripts and workflows standard. Change it in all of them at once.
