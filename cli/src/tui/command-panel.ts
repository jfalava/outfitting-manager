import { stderrOutput } from "@jfalava/ui-effect-cli/status";
import type { KeyEvent, Selection } from "@opentui/core";
import { Deferred, Effect, Queue } from "effect";

import { toError, tryPromise } from "@/effect";
import type { TerminalScreen } from "@/tui/screen";

/** Lines one step of the mouse wheel moves an embedded terminal. */
const WHEEL_LINES = 3;

/**
 * Picks what a command says to the terminal itself out of its output: program status, window
 * titles and bells. A sequence can arrive in pieces, so an unfinished one waits for the rest.
 */
export function terminalReports(): (output: string) => string {
  let pending = "";
  return (output) => {
    let reports = "";
    const rest = (pending + output).replaceAll(
      // oxlint-disable-next-line no-control-regex -- These are the control sequences to find.
      /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u0007/g,
      (sequence) => {
        // oxlint-disable-next-line no-control-regex -- As above.
        if (/^(?:\u001B\](?:0|2|7501);|\u0007)/.test(sequence)) {
          reports += sequence;
        }
        return "";
      },
    );
    // oxlint-disable-next-line no-control-regex -- As above.
    pending = /\u001B(?:\][^\u0007\u001B]*\u001B?)?$/.exec(rest)?.[0] ?? "";
    return reports;
  };
}

/** Covers the screen with an empty terminal between a title and a line of hints. */
function openPanel({ tui, renderer, palette }: TerminalScreen, title: string) {
  const covered = renderer.root.getChildren().filter((child) => child.visible);
  for (const child of covered) {
    child.visible = false;
  }
  const column = new tui.BoxRenderable(renderer, {
    flexDirection: "column",
    width: "100%",
    height: "100%",
  });
  // No side borders: a command's tables get the whole width, as they do outside tui.
  const frame = new tui.BoxRenderable(renderer, {
    flexGrow: 1,
    border: ["top", "bottom"],
    title: ` ${title} `,
  });
  const terminal = new tui.EmbeddedTerminalRenderable(renderer, {
    cols: renderer.width,
    // The borders and the hints take the other three.
    rows: Math.max(1, renderer.height - 3),
    width: "100%",
    height: "100%",
    transparentBackground: true,
  });
  const hints = new tui.TextRenderable(renderer, { content: "", height: 1, wrapMode: "none" });
  frame.add(terminal);
  column.add(frame);
  column.add(hints);
  renderer.root.add(column);

  const paint = () => {
    frame.borderColor = palette.accent;
    frame.titleColor = palette.accent;
    // The command draws with the colors of the terminal around the panel.
    terminal.write(`\u001B]10;${palette.text}\u001B\\`);
    renderer
      .getPalette({ size: 16 })
      .then(({ palette: colors }) =>
        terminal.write(
          colors
            .map((color, index) => (color ? `\u001B]4;${index};${color}\u001B\\` : ""))
            .join(""),
        ),
      )
      // Without an answer it keeps the embedded terminal's own colors.
      .catch(() => undefined);
  };
  paint();
  renderer.on("theme_mode", paint);
  const copy = (selection: Selection) => {
    renderer.copyToClipboardOSC52(selection.getSelectedText());
  };
  renderer.on("selection", copy);
  terminal.focus();
  return {
    terminal,
    hint(text: string, failed = false) {
      hints.content = ` ${text}`;
      hints.fg = failed ? palette.error : palette.muted;
    },
    /** Moves through the output, up for a negative count. */
    scroll: (lines: number) => {
      const direction = lines < 0 ? "up" : "down";
      for (let moved = 0; moved < Math.abs(lines); moved += WHEEL_LINES) {
        terminal.processMouseEvent(
          new tui.MouseEvent(terminal, {
            type: "scroll",
            button: 0,
            x: terminal.x,
            y: terminal.y,
            modifiers: { shift: false, alt: false, ctrl: false },
            scroll: { direction, delta: 1 },
          }),
        );
      }
    },
    close: () => {
      renderer.off("theme_mode", paint);
      renderer.off("selection", copy);
      renderer.clearSelection();
      column.destroyRecursively();
      for (const child of covered) {
        child.visible = true;
      }
    },
  };
}

type Panel = ReturnType<typeof openPanel>;

/** Waits with the output on screen. True for Enter or Esc; false for Ctrl-C or Ctrl-D, which quit. */
const waitForReturn = Effect.fn(function* (
  { renderer }: TerminalScreen,
  { terminal, scroll }: Panel,
) {
  const steps = new Map<string, () => number>([
    ["up", () => -1],
    ["k", () => -1],
    ["down", () => 1],
    ["j", () => 1],
    ["pageup", () => -terminal.height],
    ["pagedown", () => terminal.height],
    ["home", () => -terminal.getScroll().total],
    ["end", () => terminal.getScroll().total],
  ]);
  const answer = yield* Deferred.make<boolean>();
  const onKey = (key: KeyEvent) => {
    key.preventDefault();
    if (key.ctrl) {
      if (key.name === "c" || key.name === "d") {
        Deferred.doneUnsafe(answer, Effect.succeed(false));
      }
    } else if (["return", "kpenter", "linefeed", "escape"].includes(key.name)) {
      Deferred.doneUnsafe(answer, Effect.succeed(true));
    } else {
      scroll(steps.get(key.name)?.() ?? 0);
    }
  };
  renderer.keyInput.on("keypress", onKey);
  return yield* Deferred.await(answer).pipe(
    Effect.ensuring(Effect.sync(() => renderer.keyInput.off("keypress", onKey))),
  );
});

/**
 * Runs `argv` in a terminal of its own that covers the screen, where the command's own output and
 * prompts decide what happens, then keeps its output until the user goes back. `label` names the
 * command and `returnTo` the screen. Resolves to the command's exit code, or to undefined when the
 * user quits with Ctrl-C instead of going back; the screen must then close. Ctrl-C while the
 * command runs reaches only the command.
 *
 * A command that `reportsStatus` owns the program status while it runs and leaves its outcome
 * there until the user goes back; for any other, the screen reports it running, then at rest. A
 * command that `closes` the screen when it succeeds says so.
 */
export const runInPanel = Effect.fn(function* (
  screen: TerminalScreen,
  argv: ReadonlyArray<string>,
  options: {
    readonly label: string;
    readonly returnTo: string;
    readonly reportsStatus: boolean;
    readonly closes?: boolean;
  },
) {
  const { status, events } = screen;
  // A key pressed twice would otherwise run the command again as soon as the screen is back.
  yield* Queue.clear(events);
  status.phase(`Running ${options.label}`);
  const panel = yield* Effect.acquireRelease(
    Effect.sync(() => openPanel(screen, options.label)),
    ({ close }) => Effect.sync(close),
  );
  const { terminal } = panel;
  panel.hint("running · keys go to the command · ctrl-c stop");

  const decoder = new TextDecoder();
  const reports = terminalReports();
  const outer = stderrOutput();
  const child = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn([...argv], {
          env: { ...process.env, TERM: "xterm-256color" },
          // Options and not a `Bun.Terminal`: with one of those the child keeps the terminal of
          // this process as /dev/tty, where sudo asks for the password (oven-sh/bun#33237).
          terminal: {
            cols: terminal.width,
            rows: terminal.height,
            data: (_pty, output) => {
              terminal.write(output);
              const report = reports(decoder.decode(output, { stream: true }));
              if (report !== "" && outer.isTTY === true) {
                outer.write(report);
              }
            },
          },
        }),
      catch: toError,
    }),
    // Hangs up on a command that still runs when the screen closes under it.
    ({ terminal: pty }) => Effect.sync(() => pty?.close()),
  );
  terminal.onTerminalResize = (cols, rows) => child.terminal?.resize(cols, rows);
  terminal.onData = (input) => child.terminal?.write(input);

  const code = yield* tryPromise(() => child.exited);
  terminal.onData = undefined;
  // Nothing types here anymore.
  terminal.write("\u001B[?25l");
  const rest = () => status.idle(`Press Enter to return to ${options.returnTo}`);
  if (!options.reportsStatus) {
    rest();
  }
  const outcome = code === 0 ? "finished" : `exited with ${code}`;
  const next =
    options.closes === true && code === 0
      ? "enter close, and start it again for the new version"
      : `enter back to ${options.returnTo}`;
  panel.hint(`${outcome} · ${next} · ↑↓ pgup pgdn scroll · ctrl-c quit`, code !== 0);
  if (yield* waitForReturn(screen, panel)) {
    return code;
  }
  // At rest, so quitting clears the status as it does from the screen.
  rest();
  return undefined;
}, Effect.scoped);
