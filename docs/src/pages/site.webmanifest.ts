import tokens from "@jfalava/ui-brand/tokens.json" with { type: "json" };

export const prerender = true;

// The brand's primary colour, from @jfalava/ui-brand, instead of a hex copied by hand.
const brand = tokens.color.light.primary.hex;

export function GET(): Response {
  const manifest = {
    name: "Outfitting Manager by JFA: agnostic configuration manager for machines",
    short_name: "Outfitting Manager",
    icons: [
      {
        src: "/android-chrome-192x192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/android-chrome-512x512.png",
        sizes: "512x512",
        type: "image/png",
      },
    ],
    theme_color: brand,
    background_color: brand,
    display: "standalone",
  };
  return new Response(`${JSON.stringify(manifest, undefined, 2)}\n`, {
    headers: { "Content-Type": "application/manifest+json" },
  });
}
