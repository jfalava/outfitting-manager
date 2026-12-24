import { defineStandard } from "@jfalava/ts-standard";

export default defineStandard({
  toolchains: { docs: "astro" },
  ci: { filters: ["installer"], jobs: ["installer"] },
  release: { branch: "stable" },
});
