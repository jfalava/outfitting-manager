import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { expect, test } from "vitest";

/** Runs `script` in a Bun of its own, with the shell script `stub` on its PATH as fontget. */
async function withFontget(stub: string, script: string) {
  const root = await mkdtemp(join(tmpdir(), "outfitting-fontget-test-"));
  const bin = join(root, "bin");
  const temporary = join(root, "tmp");
  await mkdir(bin);
  await mkdir(temporary);
  await writeFile(join(bin, "fontget"), `#!/bin/sh\n${stub}\n`);
  await chmod(join(bin, "fontget"), 0o755);
  const { stdout, stderr } = spawnSync("bun", ["-e", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env["PATH"]}`,
      TMPDIR: temporary,
      NOTE: join(root, "note"),
    },
    timeout: 5000,
  });
  const left = await readdir(temporary);
  await rm(root, { recursive: true });
  return { stdout, stderr, left };
}

// The stubs are shell scripts, and Windows has no way to run one as fontget.
test.skipIf(process.platform === "win32")(
  "interrupting the fontget export ends only once fontget is gone and its folder deleted",
  async () => {
    const result = await withFontget(
      'echo $$ > "$NOTE"\nexec sleep 30',
      `
      import { existsSync, readFileSync } from "node:fs";
      import { Effect, Fiber } from "effect";
      import { installedFontgetFonts } from "./src/fonts/public";
      const pid = () =>
        existsSync(process.env.NOTE) ? readFileSync(process.env.NOTE, "utf8").trim() : "";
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
    );
    expect(result).toEqual({ stdout: "fontget is gone\n", stderr: "", left: [] });
  },
);

// FontGet's update question opens the terminal although all its stdio is captured, then waits there
// for an answer nobody knows to give.
test.skipIf(process.platform === "win32")(
  "the fontget export cannot open the terminal the command runs in",
  async () => {
    const inTerminal = `
      import { Effect } from "effect";
      import { installedFontgetFonts } from "./src/fonts/public";
      const opens = Bun.spawnSync(["sh", "-c", ": < /dev/tty"]).exitCode === 0;
      const fonts = await Effect.runPromise(installedFontgetFonts);
      await Bun.write(process.env.NOTE, "here " + opens + ", fontget " + fonts.get("opens-terminal"));
    `;
    const { stdout } = await withFontget(
      `if (: < /dev/tty) 2> /dev/null; then opens=true; else opens=false; fi
      echo '{"fonts":[{"font_id":"opens-terminal","family_names":["'$opens'"]}]}' > "$3"`,
      `
      await Bun.spawn(["bun", "-e", ${JSON.stringify(inTerminal)}], { terminal: {} }).exited;
      console.log(await Bun.file(process.env.NOTE).text());
      `,
    );
    expect(stdout).toBe("here true, fontget false\n");
  },
);
