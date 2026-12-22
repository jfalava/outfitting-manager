import { createInterface } from "node:readline/promises";

import { ProgramStatus } from "@jfalava/ui-effect-cli/status";
import type { StatusSession } from "@jfalava/ui-effect-cli/status";
import type * as OpenTui from "@opentui/core";
import type { CliRenderer, InputRenderable, KeyEvent } from "@opentui/core";
import { Data, Effect, Exit, Queue } from "effect";

import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import { runCommand } from "@/process/run";

const PALETTES = {
  dark: {
    text: "#d0d0d0",
    muted: "#8a8a8a",
    accent: "#7aa2f7",
    error: "#f7768e",
    warning: "#e0af68",
    cursorBg: "#2c3650",
  },
  light: {
    text: "#24292f",
    muted: "#6e7781",
    accent: "#0969da",
    error: "#cf222e",
    warning: "#9a6700",
    cursorBg: "#dbe7fb",
  },
} as const;

export type Palette = (typeof PALETTES)[keyof typeof PALETTES];

export type Tui = typeof OpenTui;

type ScreenEvent = Data.TaggedEnum<{
  Key: { readonly key: KeyEvent };
  Submit: { readonly value: string };
}>;
const ScreenEvent = Data.taggedEnum<ScreenEvent>();

/** What every full-screen view draws with and waits on. */
export interface TerminalScreen {
  readonly tui: Tui;
  readonly renderer: CliRenderer;
  readonly palette: Palette;
  readonly events: Queue.Queue<ScreenEvent>;
  /** The invocation's program status: idle while the screen waits for a key. */
  readonly status: StatusSession;
}

/** Takes over the terminal until the scope closes, in the terminal's light or dark palette. */
export const openScreen = Effect.gen(function* () {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return yield* new CliFailure({ message: "tui needs an interactive terminal." });
  }
  const tui = yield* tryPromise(() => import("@opentui/core"));
  const renderer = yield* Effect.acquireRelease(
    tryPromise(() =>
      tui.createCliRenderer({
        exitOnCtrlC: false,
        // SIGHUP is left out: OpenTUI would close only its renderer, and this process would
        // outlive the terminal window it was drawn in.
        exitSignals: ["SIGINT", "SIGTERM", "SIGQUIT", "SIGABRT", "SIGPIPE", "SIGBREAK", "SIGBUS"],
      }),
    ),
    (created) => Effect.sync(() => created.destroy()),
  );
  const palette = PALETTES[(yield* tryPromise(() => renderer.waitForThemeMode(500))) ?? "dark"];
  return {
    tui,
    renderer,
    palette,
    events: yield* Queue.unbounded<ScreenEvent>(),
    status: yield* ProgramStatus,
  } satisfies TerminalScreen;
});

type Drawing = Pick<TerminalScreen, "tui" | "renderer" | "palette">;

/** A rounded box with a title on its border; it grows to fill the column it is in. */
export function buildPanel({ tui, renderer, palette }: Drawing, title: string) {
  return new tui.BoxRenderable(renderer, {
    flexGrow: 1,
    flexDirection: "column",
    border: true,
    borderStyle: "rounded",
    borderColor: palette.muted,
    title,
    titleColor: palette.accent,
    paddingLeft: 1,
    paddingRight: 1,
  });
}

/** A text input that looks like the text around it. */
export function buildInput({ tui, renderer, palette }: Drawing) {
  return new tui.InputRenderable(renderer, {
    flexGrow: 1,
    textColor: palette.text,
    focusedTextColor: palette.text,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
  });
}

/** One line that asks for text: a label and an input. */
export function buildPrompt(drawing: Drawing) {
  const { tui, renderer, palette } = drawing;
  const promptLabel = new tui.TextRenderable(renderer, { content: "", fg: palette.accent });
  const input = buildInput(drawing);
  const promptRow = new tui.BoxRenderable(renderer, { flexDirection: "row", height: 1 });
  promptRow.add(promptLabel);
  promptRow.add(input);
  return { promptLabel, input, promptRow };
}

/** Stacks `children` over the whole terminal. */
export function mountColumn(
  { tui, renderer }: Drawing,
  children: ReadonlyArray<OpenTui.Renderable>,
) {
  const root = new tui.BoxRenderable(renderer, {
    flexDirection: "column",
    width: "100%",
    height: "100%",
    paddingLeft: 1,
    paddingRight: 1,
  });
  for (const child of children) {
    root.add(child);
  }
  renderer.root.add(root);
}

/**
 * Sends the keys the screen `owns` to its event queue, and what an input submits. The focused
 * list or input gets every other key.
 */
export function routeInput(
  { tui, renderer, events }: TerminalScreen,
  inputs: ReadonlyArray<InputRenderable>,
  owns: (key: KeyEvent) => boolean,
) {
  renderer.keyInput.on("keypress", (key: KeyEvent) => {
    if (owns(key)) {
      key.preventDefault();
      Queue.offerUnsafe(events, ScreenEvent.Key({ key }));
    }
  });
  for (const input of inputs) {
    input.on(tui.InputRenderableEvents.ENTER, (value: string) => {
      Queue.offerUnsafe(events, ScreenEvent.Submit({ value }));
    });
  }
}

/** Draws, then runs one event at a time until a handler yields true. `idle` names the wait. */
export const runScreen = <E, R>(
  screen: TerminalScreen,
  view: {
    readonly idle: string;
    readonly render: () => void;
    readonly onKey: (key: KeyEvent) => Effect.Effect<boolean, E, R>;
    readonly onSubmit: (value: string) => Effect.Effect<boolean, E, R>;
  },
) =>
  Effect.gen(function* () {
    view.render();
    let quit = false;
    while (!quit) {
      screen.status.idle(view.idle);
      const event = yield* Queue.take(screen.events);
      quit = yield* ScreenEvent.$match(event, {
        Key: ({ key }) => view.onKey(key),
        Submit: ({ value }) => view.onSubmit(value),
      });
      view.render();
    }
  });

/** Runs `work` while the screen stays up. Esc or Ctrl-C stops it, which resolves to undefined. */
export const cancellable = <A, E, R>(screen: TerminalScreen, work: Effect.Effect<A, E, R>) => {
  const cancelled = Effect.gen(function* () {
    let stop = false;
    while (!stop) {
      stop = ScreenEvent.$match(yield* Queue.take(screen.events), {
        Key: ({ key }) => key.name === "escape" || (key.ctrl && key.name === "c"),
        Submit: () => false,
      });
    }
    return undefined;
  });
  return Effect.raceFirst(work, cancelled);
};

/** Waits for Enter on the plain terminal, so a command's output stays readable until then. */
async function waitForEnter(returnTo: string): Promise<void> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await reader.question(`\nPress Enter to return to ${returnTo}.`);
  } finally {
    reader.close();
  }
}

/**
 * Runs `argv` on the plain terminal, where the command's own output and prompts decide what
 * happens, then waits for Enter and brings the screen back. `label` names the command and
 * `returnTo` the screen. Resolves to the command's exit code.
 *
 * A command that `reportsStatus` owns the program status while it runs and leaves its outcome
 * there until Enter; for any other, the screen reports it running, then at rest. A command that
 * `closes` the screen leaves the plain terminal as it is when it succeeds.
 */
export const runAttached = Effect.fn(function* (
  screen: TerminalScreen,
  argv: ReadonlyArray<string>,
  options: {
    readonly label: string;
    readonly returnTo: string;
    readonly reportsStatus: boolean;
    readonly closes?: boolean;
  },
) {
  yield* tryPromise(() => screen.renderer.suspend());
  // Suspending clears the window title, so the report comes after it.
  screen.status.phase(`Running ${options.label}`);
  const [command, ...args] = argv;
  const result = yield* tryPromise(() => runCommand(command!, args)).pipe(
    Effect.onExit((exit) =>
      options.closes === true && Exit.isSuccess(exit) && exit.value.code === 0
        ? Effect.void
        : // A terminal that cannot be restored is a defect, not a command failure.
          Effect.promise(async () => {
            if (!options.reportsStatus) {
              screen.status.idle(`Press Enter to return to ${options.returnTo}`);
            }
            await waitForEnter(options.returnTo);
            await screen.renderer.resume();
          }),
    ),
  );
  return result.code;
});
