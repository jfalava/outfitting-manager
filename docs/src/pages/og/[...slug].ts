import { getOgImagePages, getPageSection } from "@cloudflare/nimbus-docs/runtime";
import type { APIRoute, GetStaticPaths } from "astro";

import { drawCard } from "./_card";

// Prerender every card as a static asset.
export const prerender = true;

// One card per page, written at the page's `ogImageUrl`: each key is the path under /og/, `.png`
// included.
export const getStaticPaths = (async () =>
  Object.entries(await getOgImagePages()).map(([slug, page]) => ({
    params: { slug },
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
    { headers: { "Content-Type": "image/png" } },
  );
