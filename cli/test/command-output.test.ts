import { Writable } from "node:stream";

import { createProgress } from "@jfalava/ui-effect-cli/progress";
import { expect, test } from "vitest";

import { logCommandOutput, runCommand } from "@/process";

function captureStream(isTTY: boolean) {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  Object.defineProperty(stream, "isTTY", { value: isTTY });
  return {
    stream: stream as unknown as NodeJS.WriteStream,
    output: () => chunks.join(""),
  };
}

test("captured command output collapses download redraws and keeps diagnostics", async () => {
  const output = captureStream(false);
  const progress = createProgress("Windows apply", 1, { stream: output.stream });
  logCommandOutput(progress, {
    code: 1,
    stdout: "Downloading 0%\rDownloading 42%\rDownloading 100%\r\nExtracting\r",
    stderr: "Hash check failed\r\nExpected: abc\r\nActual: def\r",
  });
  progress.finish();

  const rendered = output.output();
  expect(rendered).toContain("Downloading 100%\n    Extracting\n");
  expect(rendered).not.toContain("Downloading 0%");
  expect(rendered).not.toContain("Downloading 42%");
  expect(rendered).toContain("Hash check failed\n    Expected: abc\n    Actual: def\n");
});

// The command has ended by then, but what it started still holds its output open.
test.skipIf(process.platform === "win32")(
  "aborting a command does not wait for what it left running",
  async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 500);
    await expect(
      runCommand("sh", ["-c", "sleep 3 & exit 0"], { inherit: false, signal: abort.signal }),
    ).rejects.toThrow();
  },
);
