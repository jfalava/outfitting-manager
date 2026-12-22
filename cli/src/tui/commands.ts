import { hostname } from "node:os";

import type { KeyEvent, StyledText, TextChunk, TextRenderable } from "@opentui/core";
import { Effect, Result } from "effect";

import { tryPromise } from "@/effect";
import { errorMessage } from "@/errors";
import { hostPlatform } from "@/platform";
import {
  commandArguments,
  commandNodes,
  matching,
  missingValue,
  RootCommand,
  runnable,
  shellLine,
  visibleNodes,
} from "@/tui/command-tree";
import type { CommandNode, Field } from "@/tui/command-tree";
import { completeDirectory, fitLine } from "@/tui/paths";
import {
  buildInput,
  buildPanel,
  buildPrompt,
  cancellable,
  mountColumn,
  openScreen,
  routeInput,
  runAttached,
  runScreen,
} from "@/tui/screen";
import type { TerminalScreen } from "@/tui/screen";
import { suggestionsFor } from "@/tui/suggestions";
import type { Suggestion } from "@/tui/suggestions";
import { selfInvocation } from "@/upgrade/platform";

/** Columns of the name in every list; what follows it starts at the same place. */
const NAME_WIDTH = 28;
/** Columns around a row's text: margins, borders, padding, the cursor and the scroll bar. */
const ROW_MARGIN = 9;
const WINDOWS = process.platform === "win32";

/** A scrolling list of styled rows that keeps the row under the cursor in view. */
function buildRows({ tui, renderer, palette }: TerminalScreen) {
  const box = new tui.ScrollBoxRenderable(renderer, {
    flexGrow: 1,
    minHeight: 1,
  });
  box.focusable = false;
  const rows: TextRenderable[] = [];
  return {
    box,
    /** As tall as `lines` rows when there is room; the box scrolls when there is not. */
    fit(lines: number) {
      box.height = lines;
      // OpenTUI stops a box from shrinking when its height is set.
      box.flexShrink = 1;
    },
    draw(lines: ReadonlyArray<StyledText>, cursor: number) {
      while (rows.length > lines.length) {
        rows.pop()!.destroy();
      }
      while (rows.length < lines.length) {
        const row = new tui.TextRenderable(renderer, {
          width: "100%",
          height: 1,
          wrapMode: "none",
        });
        rows.push(row);
        box.add(row);
      }
      for (const [index, row] of rows.entries()) {
        const selected = index === cursor;
        const { chunks } = lines[index]!;
        // A text paints its background only behind characters, so spaces fill the cursor's row.
        row.content = new tui.StyledText(
          selected ? [...chunks, tui.fg(palette.text)(" ".repeat(renderer.width))] : chunks,
        );
        row.bg = selected ? palette.cursorBg : "transparent";
      }
      const current = rows[cursor];
      if (current !== undefined) {
        box.scrollChildIntoView(current);
      }
    },
  };
}

function buildView(terminal: TerminalScreen) {
  const { tui, renderer, palette } = terminal;
  const line = (options: { wrapMode?: "word" | "char"; fg?: string } = {}) =>
    new tui.TextRenderable(renderer, {
      content: "",
      flexShrink: 0,
      wrapMode: options.wrapMode ?? "word",
      fg: options.fg ?? palette.muted,
    });
  const header = line();
  const list = buildPanel(terminal, " Commands ");
  list.minHeight = 4;
  const nodes = buildRows(terminal);
  list.add(nodes.box);

  // As tall as its content up to two thirds of the screen, where its rows scroll.
  const side = buildPanel(terminal, "");
  side.flexGrow = 0;
  side.flexShrink = 0;
  side.maxHeight = "66%";
  const rows = buildRows(terminal);
  rows.box.flexGrow = 0;
  const field = buildInput(terminal);
  field.position = "absolute";
  // Above the row it is typed in, which paints its whole width.
  field.zIndex = 1;
  field.left = NAME_WIDTH + 2;
  field.right = 0;
  field.visible = false;
  field.backgroundColor = palette.cursorBg;
  field.focusedBackgroundColor = palette.cursorBg;
  rows.box.add(field);
  const detail = line({ fg: palette.text });
  const extra = line();
  const command = line({ wrapMode: "char", fg: palette.text });
  for (const part of [rows.box, detail, extra, command]) {
    side.add(part);
  }

  const status = line();
  const hints = line();
  const { promptLabel, input: filter, promptRow } = buildPrompt(terminal);
  promptLabel.content = "Filter: ";
  mountColumn(terminal, [header, list, side, status, hints, promptRow]);
  return {
    header,
    list,
    nodes,
    side,
    rows,
    field,
    detail,
    extra,
    command,
    status,
    hints,
    filter,
    promptRow,
  };
}

interface PickList {
  readonly choices: ReadonlyArray<Suggestion>;
  /** Any other value works too, so the last row starts typing one. */
  readonly open: boolean;
  /** The row under the cursor. */
  row: number;
}

const pickRows = (pick: PickList) => pick.choices.length + (pick.open ? 1 : 0);

/** A command's form while it is open. */
interface Form {
  readonly node: CommandNode;
  readonly values: Map<string, string>;
  /** The row under the cursor: a field, or Run after the last one. */
  row: number;
  /** The value before typing began, which esc brings back; undefined while nothing is typed. */
  before: string | undefined;
  /** The values to pick from for the field under the cursor, while they are open. */
  pick: PickList | undefined;
}

interface ScreenState {
  readonly nodes: ReadonlyArray<CommandNode>;
  /** Paths of the open groups. */
  readonly opened: Set<string>;
  filter: string;
  filtering: boolean;
  /** Path of the command or group under the cursor. */
  cursor: string;
  form: Form | undefined;
  /** What was typed in each command's form, by path, until the command succeeds. */
  readonly drafts: Map<string, Map<string, string>>;
  message: string;
  failed: boolean;
}

interface Screen extends TerminalScreen {
  readonly view: ReturnType<typeof buildView>;
  readonly state: ScreenState;
}

const shown = ({ state }: Screen) => visibleNodes(state.nodes, state.opened, state.filter);
const cursorRow = (screen: Screen) =>
  Math.max(
    0,
    shown(screen).findIndex((node) => node.path === screen.state.cursor),
  );
const current = (screen: Screen) => shown(screen)[cursorRow(screen)];
const isGroup = (node: CommandNode) => node.children.length > 0;
const isOpen = ({ state }: Screen, node: CommandNode) =>
  isGroup(node) && (state.filter.trim() !== "" || state.opened.has(node.path));
const fieldAt = (form: Form): Field | undefined => form.node.fields[form.row];
const shorten = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
const roomAfterName = (screen: Screen) => screen.renderer.width - NAME_WIDTH - ROW_MARGIN;
const count = (total: number) => `${total} command${total === 1 ? "" : "s"}`;

function report(screen: Screen, message: string, failed = false) {
  screen.state.message = message;
  screen.state.failed = failed;
}

/** Styled rows in the screen's palette: a cursor column, a padded name, then the rest. */
function painter({ tui, palette }: Screen) {
  const accent = (text: string) => tui.fg(palette.accent)(text);
  const muted = (text: string) => tui.fg(palette.muted)(text);
  const plain = (text: string) => tui.fg(palette.text)(text);
  return {
    accent,
    muted,
    plain,
    strong: (text: string) => tui.bold(plain(text)),
    row: (selected: boolean, name: ReadonlyArray<TextChunk>, rest: ReadonlyArray<TextChunk>) => {
      const width = name.reduce((sum, chunk) => sum + chunk.text.length, 0);
      const padding = " ".repeat(Math.max(1, NAME_WIDTH - width));
      return new tui.StyledText([accent(selected ? "▶ " : "  "), ...name, plain(padding), ...rest]);
    },
  };
}

function renderList(screen: Screen) {
  const { view, state } = screen;
  const { accent, muted, plain, strong, row } = painter(screen);
  const nodes = shown(screen);
  const cursor = cursorRow(screen);
  const room = roomAfterName(screen);
  view.list.title =
    state.filter.trim() === ""
      ? " Commands "
      : ` Commands · filter "${state.filter}" · ${matching(state.nodes, state.filter).length} found `;
  view.list.borderColor = state.form === undefined ? screen.palette.accent : screen.palette.muted;
  view.nodes.draw(
    nodes.length === 0
      ? [new screen.tui.StyledText([muted("  No command matches.")])]
      : nodes.map((node, index) => {
          const indent = plain("  ".repeat(node.depth));
          const description = index === cursor ? plain : muted;
          return row(
            index === cursor,
            isGroup(node)
              ? [indent, accent(isOpen(screen, node) ? "- " : "+ "), strong(node.name)]
              : [indent, plain(`  ${node.name}`)],
            [description(shorten(node.description, room))],
          );
        }),
    cursor,
  );
}

/** What the command or group under the cursor is, before it is opened. */
function renderPreview(screen: Screen) {
  const { view } = screen;
  const node = current(screen);
  view.side.visible = node !== undefined;
  view.rows.box.visible = false;
  view.command.visible = false;
  if (node === undefined) {
    return;
  }
  view.side.title = isGroup(node)
    ? ` ${node.path} · ${count(runnable(node.children).length)} `
    : ` ${node.path} `;
  view.detail.content = node.description;
  const names = isGroup(node)
    ? node.children.map((child) => child.name)
    : node.fields.map((field) => `${field.label}${field.required ? " *" : ""}`);
  view.extra.content = names.length === 0 ? "No options." : names.join("  ");
}

function fieldValue(screen: Screen, form: Form, field: Field): TextChunk {
  const { muted, plain } = painter(screen);
  const value = form.values.get(field.label) ?? "";
  if (field.type === "toggle") {
    return value === "" ? muted("[ ] no") : plain("[x] yes");
  }
  return value === "" ? muted("(not set)") : plain(value);
}

function renderForm(screen: Screen, form: Form) {
  const { view } = screen;
  const { accent, plain, row } = painter(screen);
  const { fields } = form.node;
  const field = fieldAt(form);
  view.side.title = ` ${form.node.path} `;
  view.rows.fit(fields.length + 1);
  view.rows.draw(
    [
      ...fields.map((one, index) =>
        row(
          index === form.row,
          [plain(one.label), accent(one.required ? " *" : "")],
          index === form.row && form.before !== undefined ? [] : [fieldValue(screen, form, one)],
        ),
      ),
      row(form.row === fields.length, [screen.tui.bold(accent("Run"))], []),
    ],
    form.row,
  );
  view.detail.content =
    field === undefined
      ? form.node.description
      : field.description || (field.required ? "Required." : "Optional.");
  view.command.content = `$ outfitting-manager ${shellLine(
    commandArguments(form.node, form.values, WINDOWS),
    WINDOWS,
  )}`;
}

function renderPick(screen: Screen, form: Form, pick: PickList) {
  const { view } = screen;
  const { accent, muted, plain, row } = painter(screen);
  const room = roomAfterName(screen);
  view.side.title = ` ${form.node.path} · pick ${fieldAt(form)?.label} `;
  view.rows.fit(pickRows(pick));
  view.rows.draw(
    [
      ...pick.choices.map(({ value, note }, index) =>
        row(
          index === pick.row,
          [plain(shorten(value, NAME_WIDTH - 2))],
          [(index === pick.row ? plain : muted)(shorten(note, room))],
        ),
      ),
      ...(pick.open ? [row(pick.row === pick.choices.length, [accent("Type a value")], [])] : []),
    ],
    pick.row,
  );
  view.detail.content = fieldAt(form)?.description ?? "";
}

function enterHint(field: Field | undefined): string {
  if (field === undefined) {
    return "enter run";
  }
  return { toggle: "enter toggle", choice: "enter pick", path: "enter type", text: "enter type" }[
    field.type
  ];
}

function formHints(form: Form): string {
  const field = fieldAt(form);
  if (form.pick !== undefined) {
    return "↑↓ move · enter pick · esc back";
  }
  if (form.before !== undefined) {
    return `enter done · ${field?.type === "path" && !field.variadic ? "tab complete a folder · " : ""}esc undo`;
  }
  const clear = field !== undefined && (form.values.get(field.label) ?? "") !== "";
  return `↑↓ move · ${enterHint(field)} · ${clear ? "backspace clear · " : ""}esc back`;
}

function listHints(screen: Screen): string {
  const node = current(screen);
  const filtered = screen.state.filter.trim() !== "";
  return [
    "↑↓ move",
    "/ filter",
    node === undefined
      ? ""
      : !isGroup(node)
        ? "enter open"
        : filtered
          ? "enter first match"
          : `enter ${isOpen(screen, node) ? "close" : "expand"}`,
    filtered ? "esc clear filter" : (node?.depth ?? 0) > 0 ? "← close group" : "",
    "q quit",
  ]
    .filter((hint) => hint !== "")
    .join(" · ");
}

function render(screen: Screen) {
  const { tui, palette, view, state } = screen;
  const { form } = state;
  view.header.content = tui.t`${tui.bold(tui.fg(palette.accent)("Outfitting Manager"))}  ${tui.fg(palette.muted)(`${hostPlatform()} · ${hostname()} · ${count(runnable(state.nodes).length)}`)}`;
  renderList(screen);
  view.side.borderColor = form === undefined ? palette.muted : palette.accent;
  if (form === undefined) {
    renderPreview(screen);
  } else {
    view.side.visible = true;
    view.rows.box.visible = true;
    view.command.visible = form.pick === undefined;
    if (form.pick === undefined) {
      renderForm(screen, form);
    } else {
      renderPick(screen, form, form.pick);
    }
  }
  view.extra.visible = form === undefined;
  view.status.content = state.message;
  view.status.fg = state.failed ? palette.error : palette.muted;
  view.hints.content = form === undefined ? listHints(screen) : formHints(form);
  view.hints.visible = !state.filtering;
  view.promptRow.visible = state.filtering;
  focusInput(screen);
}

/** Gives the keyboard to the input that is being typed in, or to none. */
function focusInput({ view, state }: Screen) {
  const typing = state.form?.before !== undefined;
  view.field.visible = typing;
  if (typing) {
    view.field.top = state.form?.row ?? 0;
    view.field.focus();
  } else {
    view.field.blur();
  }
  if (state.filtering) {
    view.filter.focus();
  } else {
    view.filter.blur();
  }
}

const clamp = (value: number, length: number) => Math.min(Math.max(value, 0), length - 1);

function move(screen: Screen, step: number) {
  const { form } = screen.state;
  report(screen, "");
  if (form?.pick !== undefined) {
    form.pick.row = clamp(form.pick.row + step, pickRows(form.pick));
  } else if (form !== undefined) {
    form.row = clamp(form.row + step, form.node.fields.length + 1);
  } else {
    const nodes = shown(screen);
    screen.state.cursor = nodes[clamp(cursorRow(screen) + step, nodes.length)]?.path ?? "";
  }
}

const parentPath = (path: string) => path.split(" ").slice(0, -1).join(" ");

/** Opens every group around `path`, so its row is in the list. */
function reveal({ state }: Screen, path: string) {
  for (let group = parentPath(path); group !== ""; group = parentPath(group)) {
    state.opened.add(group);
  }
}

function openForm(screen: Screen, node: CommandNode) {
  const { state } = screen;
  const values = state.drafts.get(node.path) ?? new Map<string, string>();
  state.drafts.set(node.path, values);
  report(screen, "");
  state.form = {
    node,
    values,
    row: missingValue(node, values)?.field ?? node.fields.length,
    before: undefined,
    pick: undefined,
  };
}

/** Enter in the list: opens a command's form, or opens and closes a group. */
function choose(screen: Screen) {
  const { state } = screen;
  const node = current(screen);
  if (node === undefined) {
    return;
  }
  if (!isGroup(node)) {
    openForm(screen, node);
  } else if (state.filter.trim() !== "") {
    state.cursor = shown(screen).find(
      (one) => !isGroup(one) && one.path.startsWith(`${node.path} `),
    )!.path;
  } else if (!state.opened.delete(node.path)) {
    state.opened.add(node.path);
  }
}

/** Closes the open group under the cursor, or the group the cursor is in. */
function closeGroup(screen: Screen) {
  const node = current(screen);
  if (node === undefined || screen.state.filter.trim() !== "") {
    return;
  }
  const group = isOpen(screen, node) ? node.path : parentPath(node.path);
  if (group !== "") {
    screen.state.opened.delete(group);
    screen.state.cursor = group;
  }
}

/** Right arrow: opens a closed group, then steps into it. */
function enterGroup(screen: Screen) {
  const node = current(screen);
  if (node === undefined || !isGroup(node)) {
    return;
  }
  if (isOpen(screen, node)) {
    move(screen, 1);
  } else {
    screen.state.opened.add(node.path);
  }
}

/** Esc in the list: clears the filter and keeps the cursor on its command, or closes a group. */
function leave(screen: Screen) {
  const { state } = screen;
  if (state.filter === "") {
    closeGroup(screen);
    return;
  }
  const path = current(screen)?.path ?? "";
  state.filter = "";
  reveal(screen, path);
}

function startFilter(screen: Screen) {
  screen.state.filtering = true;
  screen.view.filter.value = screen.state.filter;
  screen.view.filter.cursorOffset = screen.state.filter.length;
}

/** Narrows the list as the filter is typed, with the cursor on the first command found. */
function applyFilter(screen: Screen, filter: string) {
  const { state } = screen;
  state.filter = filter;
  const nodes = shown(screen);
  state.cursor =
    (filter.trim() === "" ? nodes[0] : nodes.find((node) => !isGroup(node)))?.path ?? "";
}

function startTyping(screen: Screen, form: Form, field: Field) {
  const value = form.values.get(field.label) ?? "";
  form.before = value;
  screen.view.field.value = value;
  screen.view.field.cursorOffset = value.length;
}

/** After a required value comes the next one still missing; after an optional one, the next row. */
function nextRow(form: Form) {
  form.row = fieldAt(form)?.required
    ? (missingValue(form.node, form.values)?.field ?? form.node.fields.length)
    : form.row + 1;
}

const run = Effect.fn(function* (screen: Screen, form: Form) {
  const { state } = screen;
  const { node, values } = form;
  const missing = missingValue(node, values);
  if (missing !== undefined) {
    form.row = missing.field;
    report(screen, missing.message, true);
    return false;
  }
  const label = `outfitting-manager ${node.path}`;
  // This process keeps running the old version, so a finished update ends it.
  const closes = node.path === "self-update";
  const code = yield* runAttached(
    screen,
    [...selfInvocation(), ...commandArguments(node, values, WINDOWS)],
    { label, returnTo: "Outfitting Manager", reportsStatus: true, closes },
  );
  if (code !== 0) {
    report(screen, `${label} exited with ${code}.`, true);
    return false;
  }
  state.form = undefined;
  state.drafts.delete(node.path);
  report(screen, `${label} finished.`);
  return closes;
});

/** Opens the values to pick from, with the cursor on the one the field holds. */
function openPick(form: Form, field: Field, pick: Omit<PickList, "row">) {
  const held = form.values.get(field.label);
  form.pick = {
    ...pick,
    row: Math.max(
      0,
      pick.choices.findIndex(({ value }) => value === held),
    ),
  };
}

/** Offers the values this machine knows for the field, or starts typing when it knows none. */
const suggest = Effect.fn(function* (screen: Screen, form: Form, field: Field) {
  const lookup = suggestionsFor(form.node, field, form.values);
  if (lookup !== undefined) {
    report(screen, `Looking up ${field.label}… esc stops it.`);
    render(screen);
    screen.status.phase(`Looking up ${field.label}`);
    const found = yield* cancellable(screen, Effect.result(lookup));
    report(screen, "");
    if (found === undefined) {
      return;
    }
    if (Result.isSuccess(found) && found.success.length > 0) {
      openPick(form, field, { choices: found.success, open: true });
      return;
    }
    if (Result.isFailure(found)) {
      const reason = errorMessage(found.failure).trim().split("\n", 1)[0]!.replace(/[.]?$/, ".");
      report(screen, `${reason} Type a value instead.`);
    }
  }
  startTyping(screen, form, field);
});

/** Enter in a form: runs the command, flips a toggle, opens the choices or starts typing. */
const activate = Effect.fn(function* (screen: Screen, form: Form) {
  const field = fieldAt(form);
  report(screen, "");
  if (field === undefined) {
    return yield* run(screen, form);
  }
  if (field.type === "toggle") {
    if (!form.values.delete(field.label)) {
      form.values.set(field.label, "true");
    }
  } else if (field.type === "choice") {
    openPick(form, field, {
      choices: field.choices.map((value) => ({ value, note: "" })),
      open: false,
    });
  } else {
    yield* suggest(screen, form, field);
  }
  return false;
});

function pickCurrent(screen: Screen, form: Form, pick: PickList) {
  const field = fieldAt(form)!;
  const choice = pick.choices[pick.row];
  form.pick = undefined;
  if (choice === undefined) {
    startTyping(screen, form, field);
    return;
  }
  for (const [label, value] of Object.entries({ ...choice.also, [field.label]: choice.value })) {
    form.values.set(label, value);
  }
  nextRow(form);
}

/** Tab in a path field: completes the folder, as a shell does, and lists the ones that match. */
const completePath = Effect.fn(function* (screen: Screen, form: Form) {
  const field = fieldAt(form);
  const input = screen.view.field;
  if (field?.type !== "path" || field.variadic) {
    return;
  }
  const { value, folders } = yield* tryPromise(() => completeDirectory(input.value, WINDOWS));
  form.values.set(field.label, value);
  input.value = value;
  input.cursorOffset = value.length;
  report(
    screen,
    folders.length === 0
      ? "No folder matches."
      : folders.length === 1
        ? ""
        : fitLine(folders, (process.stdout.columns ?? 100) - 2),
    folders.length === 0,
  );
});

const STEPS = new Map([
  ["up", -1],
  ["k", -1],
  ["down", 1],
  ["j", 1],
  ["pageup", -10],
  ["pagedown", 10],
  ["home", -Infinity],
  ["end", Infinity],
]);
const ENTER = new Set(["return", "kpenter", "linefeed", "space"]);

const LIST_ACTIONS: ReadonlyMap<string, (screen: Screen) => void> = new Map([
  ["/", startFilter],
  ["escape", leave],
  ["left", closeGroup],
  ["h", closeGroup],
  ["right", enterGroup],
  ["l", enterGroup],
]);

function onListKey(screen: Screen, name: string) {
  if (ENTER.has(name)) {
    choose(screen);
  } else {
    LIST_ACTIONS.get(name)?.(screen);
  }
  return name === "q";
}

const onFormKey = Effect.fn(function* (screen: Screen, form: Form, name: string) {
  if (ENTER.has(name)) {
    if (form.pick === undefined) {
      return yield* activate(screen, form);
    }
    pickCurrent(screen, form, form.pick);
  } else if (name === "escape") {
    if (form.pick === undefined) {
      screen.state.form = undefined;
      report(screen, "");
    }
    form.pick = undefined;
  } else if ((name === "backspace" || name === "delete") && form.pick === undefined) {
    form.values.delete(fieldAt(form)?.label ?? "");
  }
  return false;
});

/** Esc and Tab while something is typed; every other key is the input's. */
const onTypingKey = Effect.fn(function* (screen: Screen, name: string) {
  const { state } = screen;
  if (state.filtering) {
    if (name === "escape") {
      state.filtering = false;
      applyFilter(screen, "");
    }
  } else if (state.form?.before !== undefined) {
    if (name === "tab") {
      yield* completePath(screen, state.form);
    } else {
      state.form.values.set(fieldAt(state.form)!.label, state.form.before);
      state.form.before = undefined;
      report(screen, "");
    }
  }
  return false;
});

const isTyping = ({ state }: Screen) => state.filtering || state.form?.before !== undefined;

const onKey = Effect.fn(function* (screen: Screen, key: KeyEvent) {
  const { form } = screen.state;
  if (key.ctrl) {
    return key.name === "c";
  }
  if (isTyping(screen)) {
    return yield* onTypingKey(screen, key.name);
  }
  const step = STEPS.get(key.name);
  if (step !== undefined) {
    move(screen, step);
    return false;
  }
  return form === undefined
    ? onListKey(screen, key.name)
    : yield* onFormKey(screen, form, key.name);
});

const onSubmit = (screen: Screen) =>
  Effect.sync(() => {
    const { state } = screen;
    if (state.filtering) {
      state.filtering = false;
    } else if (state.form !== undefined) {
      state.form.before = undefined;
      report(screen, "");
      nextRow(state.form);
    }
    return false;
  });

/** Draws what an input holds as it is typed: the narrowed list, or the command line so far. */
function followTyping(screen: Screen) {
  const { tui, view, state } = screen;
  const follow = (apply: (value: string) => void) => (value: string) => {
    if (isTyping(screen)) {
      apply(value);
      render(screen);
    }
  };
  view.filter.on(
    tui.InputRenderableEvents.INPUT,
    follow((value) => applyFilter(screen, value)),
  );
  view.field.on(
    tui.InputRenderableEvents.INPUT,
    follow((value) => state.form?.values.set(fieldAt(state.form)!.label, value)),
  );
}

/** Every command of this CLI as nested groups, each with a form that builds and runs its line. */
export const commandsScreen = Effect.gen(function* () {
  const nodes = commandNodes(yield* RootCommand);
  const terminal = yield* openScreen;
  const screen: Screen = {
    ...terminal,
    view: buildView(terminal),
    state: {
      nodes,
      opened: new Set(),
      filter: "",
      filtering: false,
      cursor: nodes[0]?.path ?? "",
      form: undefined,
      drafts: new Map(),
      message: "",
      failed: false,
    },
  };
  routeInput(
    screen,
    [screen.view.filter, screen.view.field],
    (key) =>
      !isTyping(screen) ||
      key.name === "escape" ||
      key.name === "tab" ||
      (key.ctrl && key.name === "c"),
  );
  followTyping(screen);
  terminal.renderer.on("resize", () => render(screen));
  yield* runScreen(screen, {
    idle: "Browsing commands",
    render: () => render(screen),
    onKey: (key) => onKey(screen, key),
    onSubmit: () => onSubmit(screen),
  });
}).pipe(Effect.scoped);
