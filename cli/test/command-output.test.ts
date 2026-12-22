import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// Callers clean up after the abort. Windows reports the process gone while it still holds its files,
// so deleting the folder it runs in is the check there.
test("aborting a command rejects once the command is gone, also one that ignores SIGTERM", async () => {
  const abort = new AbortController();
  const directory = await mkdtemp(join(tmpdir(), "outfitting-abort-"));
  let pid = 0;
  await expect(
    runCommand(
      process.execPath,
      [
        "-e",
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.error(process.pid)',
      ],
      {
        cwd: directory,
        inherit: false,
        signal: abort.signal,
        onStderrLine: (line) => {
          pid = Number(line);
          abort.abort();
        },
      },
    ),
  ).rejects.toThrow();
  await rm(directory, { recursive: true });
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
});
