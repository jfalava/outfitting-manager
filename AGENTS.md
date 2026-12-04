## Commands

- `bun run check` is the read-only gate for the whole repo; `bun run --cwd <package> check` for one package. It never rewrites files.
- `bun run fix` applies lint autofixes and formatting.
- CI: `.github/workflows/ci.yml` runs `bun run check` on every push and pull request unless only non-code files changed (its `changes` job lists them), and `main` and `stable` should require `check` before merging. Cloudflare Workers Builds only deploys, on pushes to `stable` (`bun run ci:build`, then `bun run ci:deploy`).
- Workers Builds settings live only in the Cloudflare dashboard, on the `outfitting-manager-router` Worker: one trigger, for `stable`; root directory `/`; build cache on; build variable `OUTFITTING_SYNC_TOKEN` only; watch paths include `*` and exclude `*README.md`, `*AGENTS.md`, `*CLAUDE.md`, `LICENSE*`, `.agents/*`, `.zed/*`, `.vscode/*` and `.github/dependabot.yml`.

<!-- machine-memory:start -->
<!-- machine-memory:version 7 remote -->
## Project memory

This repository keeps durable project knowledge in `machine-memory`, in a remote database shared by every checkout. Every database command takes `--remote`. `machine-memory help workflow` explains each step below in full.

- Before changing code, scan once and read the records that bear on the task: `machine-memory suggest --files "a.ts,b.ts" --remote --json-min` for known files, or `machine-memory query "<topic>" --hybrid --remote --json-min` for a topic or a task that touches no files; then `machine-memory get <id,id> --remote`. Results are candidates: judge them by `match_strength`, and "nothing relevant" is a valid outcome.
- When the user's instruction contradicts a stored record, follow the user and update the record.
- Write one fact per record, start it with the command, path or identifier it is about, and name its sources in `--refs` (`stale` checks them). Store decisions, constraints, preferences, references and gotchas. Put delivery state in one `status` record with `--expires-after-days`. Leave out pixel values, UI state and deploy outcomes, and put facts about one machine in that machine's guidance file.
- Check size before writing: `machine-memory size "<text>"`, or `--dry-run` on `add` and `update`.
- Change a record with `machine-memory update <id> "<whole new content>" --remote`. It replaces the content, so read the record first and keep the details that still hold. Leave the content out to change only tags, type or certainty. Create one with `machine-memory add "<content>" --upsert-match "<topic>" --type <type> --remote`, which updates a strong match instead of adding a duplicate.
- When a write reports `dropped` or `review_candidates` (also on stderr, in a `machine-memory:` line), restore details dropped by mistake, and update or deprecate the listed records that rely on what you changed.
- `--certainty verified` requires `--evidence`: `user_requirement`, `observed_implementation`, `verified_mechanism` or `tested_behavior`. Reading the code proves only `observed_implementation`.
- When delegating, scan once and pass the record ids to child agents. Children return findings with their evidence; the parent writes them.
- Before the final response, run `machine-memory checkpoint --remote --json-min`, then add, update or deprecate records for what the task established.

Project preference: replace obsolete systems when practical; preserve backwards compatibility only when it is explicitly required.
<!-- machine-memory:end -->
