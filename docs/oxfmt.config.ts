import { defineConfig } from "oxfmt";

import { fmtBase, skippedDocs } from "../oxfmt.config.ts";

export default defineConfig({
  ...fmtBase,
  // `.astro` files format through the optional @astrojs/compiler-rs peer.
  astro: true,
  // .nimbus/ is written by the Nimbus build, which would undo any formatting.
  ignorePatterns: [".nimbus/**", ...skippedDocs],
});
