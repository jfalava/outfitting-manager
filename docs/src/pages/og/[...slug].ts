import { getOgImagePages, getPageSection } from "@cloudflare/nimbus-docs/runtime";
import type { APIRoute, GetStaticPaths } from "astro";

import { drawCard } from "./_card";

// Prerender every card as a static asset.
export const prerender = true;

// One card per page. Each key is the page's path under /og/, which Nimbus ends in `.png`; these
// cards are JPEGs.
export const getStaticPaths = (async () =>
  Object.entries(await getOgImagePages()).map(([slug, page]) => ({
    params: { slug: slug.replace(/\.png$/, ".jpg") },
    props: { page },
  }))) satisfies GetStaticPaths;

type Page = Awaited<ReturnType<typeof getOgImagePages>>[string];

export const GET: APIRoute<{ page: Page }> = async ({ props: { page } }) =>
  new Response(
    await drawCard({
      path: page.url,
      title: page.title,
      section: await getPageSection(page),
      description: page.description,
    }),
    { headers: { "Content-Type": "image/jpeg" } },
  );
