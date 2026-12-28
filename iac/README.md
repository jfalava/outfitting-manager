# Outfitting Manager IaC

Alchemy stack for the manager API, docs site, shared router, lockfile KV/D1 storage, private-font R2
bucket, and API token binding. Platform installer Workers and their hostnames are deployed from
`jfalava/machines`.

## Configuration

Precedence is **CLI flags → environment → deployment JSON → defaults**. Select a file with
`outfitting-manager provision --deploy-config PATH` or `OUTFITTING_DEPLOY_CONFIG`; otherwise,
`outfitting.deploy.json` is discovered in the current directory. An explicitly selected missing file
is an error. Start from `iac/outfitting.deploy.example.json` to configure your own deployment.

Generic provisioning has no custom hostname and uses the router's `workers.dev` URL unless a domain
is configured. Set `domain` in deployment JSON, `OUTFITTING_DOMAIN`, or `--domain`. An empty
`OUTFITTING_DOMAIN` or `--domain ""` clears the resolved hostname and enables the Worker URL. This
does not detach an existing custom domain: Alchemy leaves domain attachments alone when the stack
omits `domain`. The API remains under `/api`.

| Setting             | Default                     |
| ------------------- | --------------------------- |
| Stack               | `OutfittingManager`         |
| Router              | `outfitting-manager-router` |
| API                 | `outfitting-api`            |
| KV and D1           | `outfitting-lockfiles`      |
| Router blocklist KV | `<router name>-blocklist`   |
| Private-font bucket | `outfitting-private-fonts`  |
| API/docs hostname   | None; router Worker URL     |

The router is the npm package [`@jfalava/router`](https://github.com/jfalava/router), deployed as it
is with the route table in `src/routes.ts`. It strips `/api` and forwards API requests, then sends
allowlisted docs paths to the docs Worker. A new file at the root of the docs site is a 404 until it
is in that table. The private-font bucket is owned by this stack; the installer Worker in `jfalava/machines`
binds to that bucket by physical name.

## Router blocklists

The router refuses the countries and crawlers listed in its own KV namespace, under the keys
`blocked-countries` (such as `["T1"]`) and `blocked-crawlers` (such as `["GPTBot"]`). A deploy
creates the namespace empty, which blocks nobody, and never changes its contents: edit the lists in
the Cloudflare dashboard. A malformed list answers 503 to every request, including the CLI's.

The namespace is named after the router Worker, so deployments with different router names never
share one.

## What `destroy` keeps

`destroy` deletes the Workers but keeps the lockfiles KV and D1, the private-font bucket and the
router's blocklist KV. Delete them by hand if you no longer need them. The policy counts only once a
deploy has saved it to the stage's state: `bunx alchemy state read <stack>/<stage>/<logical id>`
shows it as `removalPolicy`.

## Commands

- `bun run ci:build` (from the repository root) is `bun run check` across every package; Workers Builds runs it before `ci:deploy`.
- `bun run --cwd api test` tests the API, and `bun run --cwd iac test` the route table and the
  deployment configuration.
- Root `bun run deploy`, `ci:deploy`, `plan`, and `destroy` delegate to the IaC scripts, which
  explicitly select `iac/outfitting.production.deploy.json`. The production config preserves
  `outfitting.jfa.dev`; it contains no secrets. `ci:deploy` deploys non-interactively.
- `ci:deploy` first runs `ci:history`, which fetches the full Git history when the clone is shallow, as
  it is in Workers Builds. The docs take each page's "Updated" date from it, and Nimbus only warns when
  it is missing. If the fetch fails, nothing deploys.
- Direct Alchemy commands and `outfitting-manager provision` do not automatically select the
  production config. To provision that deployment through the CLI, explicitly pass
  `--deploy-config iac/outfitting.production.deploy.json` from the repository root. For another
  deployment, select its own config instead. The `dev` script also uses generic config resolution.

The default stack and resource names are still this deployment's names. Omitting the production
config does not create an isolated deployment; against the same Cloudflare account and stage,
provisioning can adopt and update those resources. Choose distinct stack and resource names for
an independent deployment.

In this repository's production deployment, the API and docs share `outfitting.jfa.dev`; `/api` is
the API path and the root serves docs. Do not bind `api.outfitting.jfa.dev` or move installer
hostnames onto the manager router. Other deployments must explicitly configure their own hostname.
