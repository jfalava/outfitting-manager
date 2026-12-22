import { spawnSync } from "node:child_process";

import { expect, test } from "vitest";

/**
 * Runs `command` as a full-screen view does, in a process of its own: a terminal sends Ctrl-C to
 * the command and to the program that started it.
 */
const attached = (command: string) =>
  spawnSync(
    "bun",
    [
      "-e",
      `
      import { BunRuntime } from "@effect/platform-bun";
      import { Console, Effect, Queue } from "effect";
      import { runAttached } from "./src/tui/screen";
      const screen = {
        renderer: {
          on: () => {},
          off: () => {},
          clearPaletteCache: () => {},
          getPalette: async () => {
            await new Promise((resolve) => setTimeout(resolve, 200));
            console.log("terminal answered");
          },
          suspend: async () => {},
          resume: async () => console.log("resumed"),
        },
        status: { phase: () => {}, idle: () => {} },
        events: Effect.runSync(Queue.unbounded()),
      };
      BunRuntime.runMain(
        runAttached(screen, ["sh", "-c", process.env.ATTACHED], {
          label: "demo", returnTo: "the list", reportsStatus: true,
        }).pipe(
          Effect.flatMap((code) => Console.log("code " + code)),
          Effect.andThen(Effect.sleep("10 seconds")),
        ),
      );
      setTimeout(() => process.kill(process.pid, "SIGINT"), 1500);
      `,
    ],
    {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, ATTACHED: command },
      input: "\n",
      timeout: 5000,
    },
  );

test("Ctrl-C ends the command a screen runs, not the screen, which handles it again afterwards", () => {
  const { stdout, status } = attached('kill -INT "$PPID"; sleep 0.3; exit 130');
  expect(stdout).toContain("resumed\ncode 130\n");
  // The second signal arrives with no command running.
  expect(status).toBe(130);
});

test("a command starts only after the terminal has answered the screen, or it would read the answers", () => {
  expect(attached("echo ran").stdout).toContain("terminal answered\nran\n");
});
