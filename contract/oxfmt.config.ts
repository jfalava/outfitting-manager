import { defineConfig } from "oxfmt";

import { workspaceFmt } from "../oxfmt.config.ts";

// schema/ is written by the status schema test, so its formatting is JSON.stringify's.
export default defineConfig({
  ...workspaceFmt,
  ignorePatterns: [...(workspaceFmt.ignorePatterns ?? []), "schema/**"],
});
