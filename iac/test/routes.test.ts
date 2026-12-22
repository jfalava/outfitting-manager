import type { Upstream } from "@jfalava/router";
import router from "@jfalava/router/worker";
import { expect, test } from "vitest";

import { routerTable } from "../src/routes";

/** Sends a request through the deployed Worker's code, with stand-ins that say what reached them. */
async function send(path: string, init?: RequestInit, docsBound = true) {
  const upstream = (name: string): Upstream => ({
    fetch: async (request) => {
      const url = new URL(request.url);
      return new Response(
        `${name} ${request.method} ${url.pathname}${url.search} ${await request.text()}`.trim(),
      );
    },
  });
  const response = await router.fetch(new Request(`https://manager.example${path}`, init), {
    ROUTER: routerTable,
    ROUTER_BLOCKLIST: { get: async () => null },
    API: upstream("API"),
    ...(docsBound && { DOCS_WORKER: upstream("DOCS") }),
  });
  return [response.status, await response.text()];
}

test("strips /api and keeps the method, query and body", async () => {
  expect(
    await send("/api/lockfiles/machine/kind?force=1", { method: "PUT", body: "snapshot" }),
  ).toEqual([200, "API PUT /lockfiles/machine/kind?force=1 snapshot"]);
  expect(await send("/api")).toEqual([200, "API GET /"]);
});

test.each(["wp-laptop", "box.php", ".env", "pma"])(
  "reaches the API for a machine named %s, which looks like a scanner's path",
  async (machine) => {
    expect(await send(`/api/status/${machine}`)).toEqual([200, `API GET /status/${machine}`]);
  },
);

test.each([
  "/",
  "/docs/cli/sync",
  "/og.jpg",
  "/og/docs/cli.jpg",
  "/_astro/site.css",
  "/_nimbus/x.js",
  "/pagefind/pagefind.js",
  "/install.sh",
  "/install.ps1",
  "/llms.txt",
  "/robots.txt",
  "/sitemap-index.xml",
])("serves %s from the docs Worker, unchanged", async (path) => {
  expect(await send(path)).toEqual([200, `DOCS GET ${path}`]);
});

test.each(["/unexpected", "/apiary", "/docsx", "/install.sh/x", "/installxsh", "/%61pi/x"])(
  "answers 404 for %s",
  async (path) => {
    expect(await send(path)).toEqual([404, "Not Found"]);
  },
);

test("answers 404 for the docs of a deployment without them", async () => {
  expect(await send("/docs/cli", undefined, false)).toEqual([404, "Not Found"]);
  expect(await send("/api", undefined, false)).toEqual([200, "API GET /"]);
});
