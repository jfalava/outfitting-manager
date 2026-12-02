# This Nimbus docs site

Astro-based docs. The `nimbus-docs` package handles content schemas, sidebar/TOC, MDX→markdown, build hooks, and the `nimbus` CLI. Everything in `src/` is yours to edit.

## File layout

```
astro.config.ts              # imports nimbus + defineNimbusConfig
src/
├── components.ts            # MDX globals registry — every component used in .mdx must be listed
├── components/              # AgentDirective, Header (UI components come from @jfalava/ui-astro)
├── content/
│   └── docs/*.mdx
├── content.config.ts        # registers docsCollection()
├── layouts/                 # BaseLayout (NimbusHead), DocsLayout (sidebar/TOC/breadcrumbs)
├── pages/
│   ├── [...slug].astro
│   ├── [...slug]/index.md.ts   # per-page markdown alternate
│   ├── llms.txt.ts
│   ├── og.png.ts                # site-level OG card
│   ├── og/
│   │   ├── _card.ts             # site name for @jfalava/ui-og (underscore = not a route)
│   │   └── [...slug].ts         # per-page OG cards
│   └── robots.txt.ts
```

The Nimbus UI components (`@jfalava/ui-astro/ui/<name>`), theme and prose
styles (`@jfalava/ui-astro/theme.css`) come from `@jfalava/ui-astro`, and the
fonts and colours from `@jfalava/ui-brand`, both in the
[jfalava/ui](https://github.com/jfalava/ui) repository. Change the look there,
not here.

Cloudflare deploys for this site are owned by `iac/` in `jfalava/outfitting-manager` (docs StaticSite, docs Worker, and shared API/docs router). The `jfalava/machines` repository deploys only installer Workers on the platform hostnames. Local preview: `bun run build` then serve `dist/`.

## Writing docs

Frontmatter validates against `docsSchema` (`nimbus-docs/schemas`). Required: `title`.

```mdx
---
title: My page
description: One-line summary.
---

Content here. The page H1 comes from `title` — don't repeat it in the body.

## Section heading
```

Rules:

- **Components must be PascalCase and registered in `src/components.ts`.** A pre-build validator catches typos with a "did you mean" hint.
- **Icons use `astro-icon` + Phosphor.** `<Icon name="ph:<glyph>" class="w-4 h-4" />` from `astro-icon/components`. Glyphs: [phosphoricons.com](https://phosphoricons.com).
- **Don't remove `<AgentDirective />` from `BaseLayout.astro`.** It points agents at `/llms.txt`.

## Adding things

| Goal                         | Action                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| New doc page                 | Create `src/content/docs/<slug>.mdx`. Sidebar picks it up.                                            |
| UI from registry             | Import from `@jfalava/ui-astro/ui/<slug>`. Register in `src/components.ts` if used in MDX. A component ui-astro lacks is added in jfalava/ui. |
| Feature recipe               | `bunx nimbus-docs add <feature-slug>`. Pipe the printed brief to your agent.                     |
| Custom page route            | Add a file under `src/pages/`.                                                                        |
| Custom OG style              | Share cards come from `@jfalava/ui-og`; change the design there. `src/pages/og/_card.ts` sets the site's name.                                                               |
| Check for updates            | `bunx nimbus-docs outdated` — starter files behind their tag + registry components behind.       |
| Upgrade a starter file       | `bunx nimbus-docs diff <file>` to review, `diff --apply <file>` to pull a clean upstream change. |
| Upgrade a registry component | Bump `@jfalava/ui-astro`; jfalava/ui re-syncs the Nimbus components. |

List installable items: `bunx nimbus-docs list`.

## Audit this site

When asked to audit, walk the categories below. Emit findings as:

```
- [error|warn|info] FILE:LINE — what + why + fix.
```

End with `Summary: N errors, N warnings.`

- **Config** — `astro.config.ts` calls `nimbus(defineNimbusConfig({ ... }))`; `site` is set; `editPattern` (if set) contains `{path}`; `output:` matches the deploy target.
- **Content** — `content.config.ts` registers `docsCollection()`; every `.mdx` is inside a registered collection; frontmatter validates.
- **Sidebar** — every sidebar ref resolves to a content entry; no orphans; no slug collisions.
- **MDX** — every PascalCase component in `*.mdx` is registered; code-fence languages are valid.
- **Routes** — `llms.txt.ts`, `robots.txt.ts`, `[...slug]/index.md.ts`, `og.png.ts`, `og/[...slug].ts` all exist.
- **Registry hygiene** — every `src/components/ui/<slug>/` is either MDX-registered or imported in `src/`; transitive deps (`lib/cn.ts`, etc.) exist.
- **AI surface** — `<AgentDirective />` renders in `BaseLayout.astro`; doc `<head>` has `<link rel="alternate" type="text/markdown" ...>`.
- **Search** — `data-pagefind-body` is on the docs main wrapper; after `bun run build`, `dist/pagefind/` exists with ≥1 indexed page.
- **Cloudflare** — docs ship as a StaticSite behind the shared API/docs router (`iac/alchemy.run.ts`); the installer Worker owns its platform hostnames directly in `jfalava/machines`. Build via `bun run build`.

## Don't

- Copy Nimbus registry components into `src/components/ui/` or run `nimbus-docs add` — import them from `@jfalava/ui-astro/ui/<name>`.
- Attach remark/rehype plugins via `mdx({ remarkPlugins })` — Sätteri silently drops them. Framework-side transformations run as content passes.
- Remove `<AgentDirective />` unless asked.
- Edit `src/components.ts` to bypass registration — if a component is used in `.mdx`, register it.

## Project home

[nimbus-docs.com](https://nimbus-docs.com)
