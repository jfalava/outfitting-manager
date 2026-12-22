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

export type Palette = Record<keyof (typeof PALETTES)["dark"], string>;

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
  /** The colors of the terminal's current theme. They change in place when it switches. */
  readonly palette: Readonly<Palette>;
  /** Sets colors that no render sets: `apply` runs now and again whenever the palette changes. */
  readonly paint: (apply: () => void) => void;
  readonly events: Queue.Queue<ScreenEvent>;
  /** The invocation's program status: idle while the screen waits for a key. */
  readonly status: StatusSession;
}

/**
 * Waits until the terminal has answered everything the screen asked it. A terminal answers in
 * order, so the answer to one more question comes after all the others. An answer that arrives once
 * the screen has let go of the terminal lands at the shell prompt, or in the input of the command
 * that runs next. The limit is for a terminal that never answers.
 */
const awaitReplies = Effect.fnUntraced(function* (renderer: CliRenderer) {
  let focused: boolean;
  const onFocus = () => {
    focused = true;
  };
  renderer.on("focus", onFocus);
  let answered: boolean;
  do {
    focused = false;
    // It also fails when the screen is already away or closed, and then nothing reads the answers.
    answered = yield* tryPromise(() => {
      renderer.clearPaletteCache();
      return renderer.getPalette({ size: 1 });
    }).pipe(Effect.interruptible, Effect.timeout("1 second"), Effect.isSuccess);
    // Getting the focus makes OpenTUI and the screen ask again, after the question above.
  } while (answered && focused);
  renderer.off("focus", onFocus);
});

/**
 * Takes over the terminal until the scope closes, in the terminal's light or dark palette, which
 * follows the terminal when it switches.
 */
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
    (created) => awaitReplies(created).pipe(Effect.andThen(Effect.sync(() => created.destroy()))),
  );
  const mode = yield* tryPromise(() => renderer.waitForThemeMode(500));
  const palette: Palette = { ...PALETTES[mode ?? "dark"] };
  const painted: Array<() => void> = [];
  renderer.on("theme_mode", (next: OpenTui.ThemeMode) => {
    Object.assign(palette, PALETTES[next]);
    for (const apply of painted) {
      apply();
    }
  });
  // Only with a listener here does OpenTUI ask for the colors again when the screen comes back, which
  // is how it learns of a switch while a command ran.
  renderer.on("palette", () => undefined);
  // Windows Terminal announces no switch, but whoever changes the theme there comes back to this
  // window, so ask then. A query fails only when the screen is away or closed.
  renderer.on("focus", () => {
    renderer.clearPaletteCache();
    renderer.getPalette({ size: 1 }).catch(() => undefined);
  });
  return {
    tui,
    renderer,
    palette,
    paint: (apply) => {
      painted.push(apply);
      apply();
    },
    events: yield* Queue.unbounded<ScreenEvent>(),
    status: yield* ProgramStatus,
  } satisfies TerminalScreen;
});

type Drawing = Pick<TerminalScreen, "tui" | "renderer" | "palette" | "paint">;

/** A rounded box with a title on its border; it grows to fill the column it is in. */
export function buildPanel({ tui, renderer, palette, paint }: Drawing, title: string) {
  const panel = new tui.BoxRenderable(renderer, {
    flexGrow: 1,
    flexDirection: "column",
    border: true,
    borderStyle: "rounded",
    title,
    paddingLeft: 1,
    paddingRight: 1,
  });
  paint(() => {
    panel.borderColor = palette.muted;
    panel.titleColor = palette.accent;
  });
  return panel;
}

/** A text input that looks like the text around it. */
export function buildInput({ tui, renderer, palette, paint }: Drawing) {
  const input = new tui.InputRenderable(renderer, {
    flexGrow: 1,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
  });
  paint(() => {
    input.textColor = palette.text;
    input.focusedTextColor = palette.text;
    input.cursorColor = palette.text;
  });
  return input;
}

/** One line that asks for text: a label and an input. */
export function buildPrompt(drawing: Drawing) {
  const { tui, renderer, palette, paint } = drawing;
  const promptLabel = new tui.TextRenderable(renderer, { content: "" });
  paint(() => {
    promptLabel.fg = palette.accent;
  });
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
    screen.renderer.on("theme_mode", () => view.render());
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

/**
 * Waits on the plain terminal, so a command's output stays readable. True for Enter; false for
 * Ctrl-C, or Ctrl-D, which quits.
 */
async function waitForEnter(returnTo: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await reader.question(`\nPress Enter to return to ${returnTo}.`);
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      process.stdout.write("\n");
      return false;
    }
    throw error;
  } finally {
    reader.close();
  }
}

/**
 * Leaves Ctrl-C to the command that `work` runs. The terminal sends it to this process too, where
 * the runtime's own handler would end the screen along with the command.
 */
async function withoutInterrupts<A>(work: () => Promise<A>): Promise<A> {
  const handlers = process.listeners("SIGINT");
  const ignore = () => undefined;
  // Never without a handler: the signal would then end the process.
  process.on("SIGINT", ignore);
  for (const handler of handlers) {
    process.removeListener("SIGINT", handler);
  }
  try {
    return await work();
  } finally {
    for (const handler of handlers) {
      process.on("SIGINT", handler);
    }
    process.removeListener("SIGINT", ignore);
  }
}

/**
 * Runs `argv` on the plain terminal, where the command's own output and prompts decide what
 * happens, then waits for Enter and brings the screen back. `label` names the command and
 * `returnTo` the screen. Resolves to the command's exit code, or to undefined when the user quits
 * with Ctrl-C instead of returning; the screen must then close. Ctrl-C while the command runs
 * reaches only the command.
 *
 * A command that `reportsStatus` owns the program status while it runs and leaves its outcome
 * there until Enter; for any other, the screen reports it running, then at rest. A command that
 * `closes` the screen leaves the plain terminal as it is when it succeeds.
 */
export const runAttached = Effect.fn(function* (
  screen: Pick<TerminalScreen, "renderer" | "status" | "events">,
  argv: ReadonlyArray<string>,
  options: {
    readonly label: string;
    readonly returnTo: string;
    readonly reportsStatus: boolean;
    readonly closes?: boolean;
  },
) {
  yield* awaitReplies(screen.renderer);
  yield* tryPromise(() => screen.renderer.suspend());
  // A key pressed twice would otherwise run the command again as soon as the screen is back.
  yield* Queue.clear(screen.events);
  // Suspending clears the window title, so the report comes after it.
  screen.status.phase(`Running ${options.label}`);
  const [command, ...args] = argv;
  const rest = () => screen.status.idle(`Press Enter to return to ${options.returnTo}`);
  let quit = false;
  const result = yield* tryPromise(() => withoutInterrupts(() => runCommand(command!, args))).pipe(
    Effect.onExit((exit) =>
      options.closes === true && Exit.isSuccess(exit) && exit.value.code === 0
        ? Effect.void
        : // A terminal that cannot be restored is a defect, not a command failure.
          Effect.promise(async () => {
            if (!options.reportsStatus) {
              rest();
            }
            if (await waitForEnter(options.returnTo)) {
              await screen.renderer.resume();
            } else {
              // At rest, so quitting clears the status as it does from the screen.
              rest();
              quit = true;
            }
          }),
    ),
  );
  return quit ? undefined : result.code;
});
