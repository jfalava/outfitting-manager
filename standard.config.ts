import { defineStandard } from "@jfalava/ts-standard";

export default defineStandard({
  toolchains: { docs: "astro" },
  release: { branch: "stable" },
});
