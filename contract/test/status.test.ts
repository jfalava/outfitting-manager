import { JsonSchema, Schema } from "effect";
import { describe, expect, test } from "vitest";

import {
  BackupsSection,
  BrewSection,
  BunSection,
  ConfigSection,
  decodeResponse,
  FleetResponse,
  FontsSection,
  MachineSection,
  NixSection,
  RestartsSection,
  ScoopSection,
  StatusResponse,
  WingetSection,
} from "../src/index";

describe("status schemas", () => {
  // Apps outside this repo read GET /status through this file. A change here must stay additive;
  // update it with `bunx vitest run -u` in contract.
  test.each([
    ["status-response", StatusResponse],
    ["machine-section", MachineSection],
    ["backups-section", BackupsSection],
    ["nix-section", NixSection],
    ["config-section", ConfigSection],
    ["brew-section", BrewSection],
    ["bun-section", BunSection],
    ["winget-section", WingetSection],
    ["scoop-section", ScoopSection],
    ["fonts-section", FontsSection],
    ["restarts-section", RestartsSection],
    ["fleet-response", FleetResponse],
  ] as const)("the %s JSON Schema apps read matches the committed copy", async (name, schema) => {
    const document = JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(schema));
    await expect(`${JSON.stringify(document, null, 2)}\n`).toMatchFileSnapshot(
      `../schema/${name}.json`,
    );
  });

  test("accepts any JSON as section data and refuses fractional timestamps", () => {
    const section = {
      measured_at: 1,
      received_at: 2,
      schema: 1,
      cli_version: "0.21.0",
      data: { anything: [1, null] },
    };
    const body = { machines: [{ machine: "oci-box", sections: { machine: section } }] };
    expect(decodeResponse(StatusResponse, body, "status")).toEqual(body);
    expect(
      decodeResponse(
        StatusResponse,
        {
          machines: [
            { machine: "oci-box", sections: { machine: { ...section, measured_at: 1.5 } } },
          ],
        },
        "status",
      ),
    ).toBeUndefined();
  });
});
