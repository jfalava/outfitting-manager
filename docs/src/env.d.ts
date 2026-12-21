// The type of an .astro file that tsconfig.astro.json's content mapper does not read, such as
// the components @jfalava/ui-astro ships.
declare module "*.astro" {
  import type { AstroComponentFactory } from "astro/runtime/server/index.js";

  const Component: AstroComponentFactory;
  export default Component;
}

declare namespace App {
  interface Locals {
    __nbCounters?: Map<string, number>;
  }
}
