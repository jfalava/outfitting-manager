import * as Cloudflare from "@alchemy.run/cloudflare";
import { defineRouter } from "@jfalava/router";
import * as Alchemy from "alchemy";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { retain } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

import {
  apiName,
  databaseName,
  deployConfig,
  deployDomain,
  kvTitle,
  privateFontsBucket,
  routerName,
  stackName,
} from "./src/config";
import { routerTable } from "./src/routes";
import { defineManagedSecrets } from "./src/secrets";

/** Existing account Secrets Store (provider always adopts; never deleted). */
export const SharedSecretsStore = Cloudflare.SecretsStore.Store("OutfittingManagerSecretsStore");

const API_SECRET_NAMES = ["OUTFITTING_SYNC_TOKEN"] as const;

const debugObservability = {
  enabled: true,
  headSamplingRate: 1,
  logs: {
    enabled: true,
    invocationLogs: true,
    headSamplingRate: 1,
    persist: true,
  },
  traces: {
    enabled: true,
    headSamplingRate: 1,
    persist: true,
  },
} as const;

const compatibility = {
  date: "2026-08-20",
  flags: ["nodejs_compat" as const],
};

// The lockfiles, their database and the private fonts cannot be rebuilt from this repository.
// `retain` keeps them when a stage is destroyed or a declaration here is dropped or renamed;
// Alchemy would otherwise delete them.

/** Existing lockfiles KV namespace (title match; deploy with --adopt). */
export const OutfittingApiKv = Cloudflare.KV.Namespace("OutfittingManagerApiKv", {
  title: kvTitle,
}).pipe(retain());

/**
 * The router's country and crawler blocklists. Every stage of a deployment shares it, and
 * destroying one keeps it. Worker names are unique in an account, so naming it after the router
 * keeps two deployments from adopting the same namespace.
 */
export const RouterBlocklist = Cloudflare.KV.Namespace("RouterBlocklist", {
  title: `${routerName}-blocklist`,
}).pipe(adopt(true), retain());

/** Existing D1 database + migrations from the api package. */
export const OutfittingApiDb = Cloudflare.D1.Database("OutfittingManagerApiDb", {
  name: databaseName,
  migrations: "../api/migrations",
}).pipe(retain());

/** Existing private fonts R2 bucket. */
export const OutfittingPrivateFonts = Cloudflare.R2.Bucket("OutfittingManagerPrivateFonts", {
  name: privateFontsBucket,
}).pipe(retain());

export const OutfittingApi = Cloudflare.Worker("OutfittingManagerApi", {
  name: apiName,
  main: "../api/src/index.ts",
  workersDev: false,
  observability: debugObservability,
  compatibility,
  env: {
    LOCKFILES: OutfittingApiKv,
    DB: OutfittingApiDb,
  },
});

export default Alchemy.Stack(
  stackName,
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const sharedSecretsStore = yield* SharedSecretsStore;
    yield* OutfittingPrivateFonts;
    const api = yield* OutfittingApi;

    yield* defineManagedSecrets(sharedSecretsStore, API_SECRET_NAMES);
    yield* api.bind("ApiSecretsStoreBindings", {
      bindings: API_SECRET_NAMES.map((secretName) => ({
        type: "secrets_store_secret" as const,
        name: secretName,
        secretName,
        storeId: sharedSecretsStore.storeId,
      })),
    });

    const docsAssets = yield* Cloudflare.Website.StaticSite("OutfittingManagerDocsAssets", {
      name: "outfitting-manager-docs-assets",
      cwd: "../docs",
      command: "bun run build",
      outdir: "dist",
      workersDev: false,
      compatibility,
      assets: { notFoundHandling: "404-page" },
    });
    const docsWorker = yield* Cloudflare.Worker("OutfittingManagerDocs", {
      name: "outfitting-manager-docs",
      main: "../docs/src/worker.ts",
      workersDev: false,
      observability: debugObservability,
      compatibility,
      env: {
        DOCS_ASSETS: docsAssets,
      },
    });

    const routerServices = { API: api, DOCS_WORKER: docsWorker };
    const routerBase = {
      name: routerName,
      main: import.meta.resolve("@jfalava/router/worker"),
      workersDev: deployDomain === undefined,
      observability: debugObservability,
      compatibility,
      env: {
        ...routerServices,
        ROUTER_BLOCKLIST: yield* RouterBlocklist,
        ROUTER: defineRouter(routerServices, routerTable),
      },
    };
    const routerProps =
      deployDomain === undefined ? routerBase : { ...routerBase, domain: { name: deployDomain } };
    const router = yield* Cloudflare.Worker("OutfittingManagerRouter", routerProps);

    return {
      url: router.url,
      routerUrl: router.url,
      apiUrl: Output.interpolate`${router.url}/api`,
      domain: deployDomain ?? null,
      workers: deployConfig.workers,
    };
  }),
);
