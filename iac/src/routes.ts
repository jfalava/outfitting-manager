import type { RouterConfigFor } from "@jfalava/router";

/** The files the docs Worker serves at the root. Any other root path is a 404. */
const docsRootFiles = [
  "install.sh",
  "install.ps1",
  "index.md",
  "index.mdx",
  "404",
  "404.html",
  "llms.txt",
  "llms-full.txt",
  "robots.txt",
  "og.png",
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "android-chrome-192x192.png",
  "android-chrome-512x512.png",
  "site.webmanifest",
  "sitemap-0.xml",
  "sitemap-index.xml",
];

/** The route table of `@jfalava/router`, which serves the API and the docs on one hostname. */
export const routerTable: RouterConfigFor<{ API: object; DOCS_WORKER: object }> = {
  unmatched: 404,
  routes: [
    // API paths hold machine names, which the scanner check could take for an attack.
    { path: "/api", binding: "API", upstreamPath: "/", probeCheck: false },
    {
      path: "/",
      binding: "DOCS_WORKER",
      optional: true,
      allowedPathPrefixes: ["/", "/docs", "/og", "/_astro", "/_nimbus", "/pagefind"],
      // Patterns, because a prefix would also accept the paths beneath a file.
      allowedPathPatterns: docsRootFiles.map(
        (file) => `^/${file.replaceAll(".", String.raw`\.`)}$`,
      ),
    },
  ],
};
