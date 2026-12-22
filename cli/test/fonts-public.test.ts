import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { expect, test } from "vitest";

// The stub is a shell script. Windows, which needs the wait, has no way to run one as fontget.
test.skipIf(process.platform === "win32")(
  "interrupting the fontget export ends only once fontget is gone and its folder deleted",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "outfitting-fontget-test-"));
    const bin = join(root, "bin");
    const temporary = join(root, "tmp");
    await mkdir(bin);
    await mkdir(temporary);
    const stub = join(bin, "fontget");
    await writeFile(stub, '#!/bin/sh\necho $$ > "$FONTGET_PID"\nexec sleep 30\n');
    await chmod(stub, 0o755);
    // In a process of its own, because it needs Bun, a PATH and a temporary folder.
    const { stdout, stderr } = spawnSync(
      "bun",
      [
        "-e",
        `
        import { existsSync, readFileSync } from "node:fs";
        import { Effect, Fiber } from "effect";
        import { installedFontgetFonts } from "./src/fonts/public";
        const pid = () =>
          existsSync(process.env.FONTGET_PID) ? readFileSync(process.env.FONTGET_PID, "utf8").trim() : "";
        const fiber = Effect.runFork(installedFontgetFonts);
        while (pid() === "") await Bun.sleep(5);
        await Effect.runPromise(Fiber.interrupt(fiber));
        try {
          process.kill(Number(pid()), 0);
          console.log("fontget still runs");
        } catch {
          console.log("fontget is gone");
        }
        `,
      ],
      {
        cwd: new URL("..", import.meta.url),
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${process.env["PATH"]}`,
          TMPDIR: temporary,
          FONTGET_PID: join(root, "pid"),
        },
        timeout: 5000,
      },
    );
    expect(stderr).toBe("");
    expect(stdout).toBe("fontget is gone\n");
    expect(await readdir(temporary)).toEqual([]);
    await rm(root, { recursive: true });
  },
);
