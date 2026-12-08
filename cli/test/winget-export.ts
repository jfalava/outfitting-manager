import { writeFile } from "node:fs/promises";

import type { RunCommandResult } from "@/process";

/** Answers `winget export` as WinGet does: by writing these package IDs to its --output file. */
export async function wingetExport(
  args: ReadonlyArray<string>,
  ids: Iterable<string>,
): Promise<RunCommandResult> {
  const output = args[args.indexOf("--output") + 1];
  if (args[0] !== "export" || output === undefined) {
    throw new Error(`Not a winget export: ${args.join(" ")}`);
  }
  const packages = [...ids].map((PackageIdentifier) => ({ PackageIdentifier }));
  await writeFile(
    output,
    JSON.stringify({ Sources: [{ SourceDetails: { Name: "winget" }, Packages: packages }] }),
  );
  return { code: 0, stdout: "", stderr: "" };
}
