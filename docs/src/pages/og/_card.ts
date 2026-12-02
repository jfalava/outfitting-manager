/**
 * The site's share cards, drawn by @jfalava/ui-og. The leading underscore keeps Astro from
 * routing this file.
 */
import { createShareCards } from "@jfalava/ui-og";
import { config } from "virtual:nimbus/config";

export const drawCard = await createShareCards({ url: config.site, name: "Outfitting Manager" });
