/**
 * Shared visual config for build-time OG cards.
 *
 * Edit this file to retune generated card colors, spacing, and fonts. Both
 * the per-page endpoint (`og/[...slug].ts`) and the homepage fallback
 * (`og.png.ts`) spread this object into `astro-og-canvas`.
 *
 * Leading underscore tells Astro to skip routing for this file — it sits
 * inside `src/pages/` to be next to its consumers, but it's not a route.
 */

import tokens from "@jfalava/ui-brand/tokens.json" with { type: "json" };
import type { OGImageOptions } from "astro-og-canvas";

type Rgb = [number, number, number];

/** `#rrggbb` to the RGB triple astro-og-canvas takes. */
function rgb(hex: string): Rgb {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((start) =>
    Number.parseInt(hex.slice(start, start + 2), 16),
  );
  return [r, g, b];
}

// The brand's dark theme. The dark border is translucent, so the edge takes the opaque secondary.
const dark = tokens.color.dark;

export const ogCardConfig = {
  bgGradient: [rgb(dark.background.hex), rgb(dark.card.hex)],
  border: { color: rgb(dark.secondary.hex), width: 2, side: "inline-start" },
  padding: 96,
  // Paths resolve from docs/, where `astro build` runs.
  fonts: ["./node_modules/@jfalava/ui-brand/ttf/IBMPlexSans-Bold.ttf"],
  font: {
    title: {
      color: rgb(dark.foreground.hex),
      size: 64,
      weight: "Bold",
      families: [tokens.font.sans.family],
      lineHeight: 1.1,
    },
    description: {
      color: rgb(dark["muted-foreground"].hex),
      size: 32,
      weight: "Bold",
      families: [tokens.font.sans.family],
      lineHeight: 1.3,
    },
  },
  format: "PNG",
} satisfies Partial<OGImageOptions>;
