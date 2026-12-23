import { spawnSync } from "node:child_process";

import { expect, test } from "vitest";

import { terminalReports } from "@/tui/command-panel";

/**
 * Runs `command` in a panel over a screen that says LIST and has an input, on OpenTUI's test
 * terminal, which needs Bun. `keys` is the code that drives it with `press`, `type` and `shows`.
 */
const inPanel = (command: string, keys: string) => {
  const { stdout, stderr } = spawnSync(
    "bun",
    [
      "-e",
      `
      import * as tui from "@opentui/core";
      import { createTestRenderer } from "@opentui/core/testing";
      import { Effect, Queue } from "effect";
      import { runInPanel } from "./src/tui/command-panel";
      import { routeInput } from "./src/tui/screen";
      const { renderer, mockInput, captureCharFrame, renderOnce } = await createTestRenderer({
        width: 80, height: 12, exitOnCtrlC: false,
      });
      renderer.root.add(new tui.TextRenderable(renderer, { content: "LIST" }));
      const input = new tui.InputRenderable(renderer, { width: 20 });
      renderer.root.add(input);
      const events = Effect.runSync(Queue.unbounded());
      const screen = {
        tui, renderer, events,
        palette: { text: "#000000", muted: "#000000", accent: "#000000", error: "#000000" },
        status: { phase: () => {}, idle: () => {} },
      };
      routeInput(screen, [], () => !input.focused);
      const shows = async (text) => {
        const end = Date.now() + 3000;
        while (!captureCharFrame().includes(text)) {
          if (Date.now() > end) throw new Error(text + " is missing from:\\n" + captureCharFrame());
          await Bun.sleep(10);
          await renderOnce();
        }
      };
      const press = (key, modifiers) => mockInput.pressKey(key, modifiers);
      const type = (text) => mockInput.typeText(text);
      const run = Effect.runPromise(runInPanel(screen, ["sh", "-c", process.env.IN_PANEL], {
        label: "demo", returnTo: "the list", reportsStatus: true,
      }));
      ${keys}
      const code = await run;
      await shows("LIST");
      input.focus();
      await type("typed after");
      await shows("typed after");
      console.log("code " + code, "keys left " + Effect.runSync(Queue.size(events)));
      process.exit();
      `,
    ],
    {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, IN_PANEL: command },
      timeout: 10_000,
      // OpenTUI handles SIGTERM, so it would not end a run that hangs.
      killSignal: "SIGKILL",
    },
  );
  return stdout || stderr;
};

test("a command in a panel reads its own terminal as /dev/tty, as sudo does, and gets the keys", () => {
  expect(
    inPanel(
      'printf "Password:"; read -r x < /dev/tty; echo "got $x"; exit 3',
      `
      await shows("Password:");
      await type("secret");
      press("RETURN");
      await shows("got secret");
      await shows("exited with 3");
      press("RETURN");
      `,
    ),
  ).toBe("code 3 keys left 0\n");
});

test("Ctrl-C ends the command in a panel, and quits once it has ended", () => {
  expect(
    inPanel(
      "echo ready; sleep 30",
      `
      await shows("ready");
      press("c", { ctrl: true });
      await shows("exited with 130");
      press("c", { ctrl: true });
      `,
    ),
  ).toBe("code undefined keys left 0\n");
});

test("only status reports, titles and bells pass from a command to the terminal around tui", () => {
  const status = "\u001B]7501;state=blocked:kind=auth\u001B\\";
  const title = "\u001B]2;Outfitting Manager: Password required\u0007";
  const output = `\u001B[31mred\u001B[0m${status}\u001B]8;;https://example.com\u0007link${title}\u0007\n`;
  expect(terminalReports()(output)).toBe(`${status}${title}\u0007`);
  const reports = terminalReports();
  expect([...output].map((character) => reports(character)).join("")).toBe(
    `${status}${title}\u0007`,
  );
});
