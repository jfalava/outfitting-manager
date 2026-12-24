import type { KeyEvent } from "@opentui/core";
import { Cause, Effect, Exit, FiberHandle, Result } from "effect";

import { toError, tryPromise } from "@/effect";
import { errorMessage } from "@/errors";
import { pullInventory } from "@/fonts/inventory";
import type { InventorySnapshot } from "@/fonts/inventory";
import { readFontFileNames } from "@/fonts/names";
import type { FontFace } from "@/fonts/names";
import { describeFiles, findFontFiles } from "@/fonts/plan";
import { declaredFontgetList, installedFontgetFonts } from "@/fonts/public";
import type { FontgetList } from "@/fonts/public";
import { installedFonts, macosFontDirectories, windowsFontDirectories } from "@/report/fonts";
import { configuredCredentials, SyncCredentials } from "@/sync/keychain";
import { runInPanel } from "@/tui/command-panel";
import { completeDirectory, fitLine, typedDirectory } from "@/tui/paths";
import {
  buildPanel,
  buildPrompt,
  mountColumn,
  openScreen,
  routeInput,
  runScreen,
} from "@/tui/screen";
import type { TerminalScreen } from "@/tui/screen";
import { selfInvocation } from "@/upgrade/platform";

/** Which faces the list shows, by whether this machine has them installed. */
export type InstallView = "all" | "installed" | "missing";

const NEXT_VIEW = {
  all: "installed",
  installed: "missing",
  missing: "all",
} as const satisfies Record<InstallView, InstallView>;

/**
 * The faces whose family, style, PostScript name or path contains `filter`, ignoring case, and
 * that match `view` by PostScript name against `installed`. Without `installed`, nothing is known
 * about this machine and `view` is ignored.
 */
export function visibleFaces(
  faces: ReadonlyArray<FontFace>,
  filter: string,
  view: InstallView = "all",
  installed?: ReadonlySet<string>,
): FontFace[] {
  const needle = filter.trim().toLowerCase();
  return faces.filter(
    (face) =>
      (installed === undefined ||
        view === "all" ||
        installed.has(face.postscriptName) === (view === "installed")) &&
      [face.family, face.style, face.postscriptName, face.path].some((field) =>
        field.toLowerCase().includes(needle),
      ),
  );
}

/**
 * Marks every face of `face`'s family, or clears them when all are marked already.
 * Hidden faces count: a family is one unit whatever the filter shows.
 */
export function toggleFamily(
  faces: ReadonlyArray<FontFace>,
  marked: ReadonlySet<string>,
  face: FontFace,
): Set<string> {
  const family = faces.filter((candidate) => candidate.family === face.family);
  const next = new Set(marked);
  const allMarked = family.every((candidate) => marked.has(candidate.path));
  for (const candidate of family) {
    if (allMarked) {
      next.delete(candidate.path);
    } else {
      next.add(candidate.path);
    }
  }
  return next;
}

/**
 * What a command acts on: every marked key, including rows the filter hides, or the row under
 * the cursor when none is marked. Keys are archive paths, which name exactly one face, or
 * FontGet IDs.
 */
export function chosenKeys(marked: ReadonlySet<string>, current: string | undefined): string[] {
  if (marked.size > 0) {
    return [...marked].toSorted();
  }
  return current === undefined ? [] : [current];
}

/**
 * The fontget list's IDs whose ID or installed family names contain `filter`, ignoring case,
 * and that match `view` against what FontGet reports installed. Without `installed`, `view` is
 * ignored.
 */
export function visiblePublicFonts(
  ids: ReadonlyArray<string>,
  filter: string,
  view: InstallView = "all",
  installed?: ReadonlyMap<string, ReadonlyArray<string>>,
): string[] {
  const needle = filter.trim().toLowerCase();
  return ids.filter(
    (id) =>
      (installed === undefined || view === "all" || installed.has(id) === (view === "installed")) &&
      [id, ...(installed?.get(id) ?? [])].some((field) => field.toLowerCase().includes(needle)),
  );
}

const COLUMN_WIDTHS = { family: 26, style: 18, postscript: 30 } as const;

function cell(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

function faceRow(face: FontFace, marked: boolean, installed: boolean): string {
  return `${marked ? "●" : " "} ${installed ? "✓" : " "} ${cell(face.family, COLUMN_WIDTHS.family)} ${cell(face.style, COLUMN_WIDTHS.style)} ${cell(face.postscriptName, COLUMN_WIDTHS.postscript)} ${face.path}`;
}

// The list draws a padding cell and its "▶ " cursor before each row; the mark and installed
// columns follow.
const HEADER_ROW = `       ${cell("FAMILY", COLUMN_WIDTHS.family)} ${cell("STYLE", COLUMN_WIDTHS.style)} ${cell("POSTSCRIPT", COLUMN_WIDTHS.postscript)} PATH`;

const ID_WIDTH = 34;
const PUBLIC_HEADER_ROW = `       ${cell("FONTGET ID", ID_WIDTH)} INSTALLED FAMILIES`;

function publicRow(id: string, marked: boolean, families: ReadonlyArray<string> | undefined) {
  return `${marked ? "●" : " "} ${families === undefined ? " " : "✓"} ${cell(id, ID_WIDTH)} ${families?.join(", ") ?? ""}`;
}

/** The private archive, the public fontget list, or the fonts of a folder to publish from. */
type Section = "private" | "public" | "pick";

// Browsing keys, then the keys that run a command; each line fits a 100-column terminal.
const HINTS = {
  private:
    "tab public · space mark · f family · / filter · i installed/missing · g reload · q quit\np publish · d remove · r repopulate · e endpoint · c credentials",
  public:
    "tab private · space mark · / filter · i installed/missing · g reload · q quit\na add with fontget",
  pick: "space mark · f family · a all shown · / filter · esc back · ✓ already in the archive\np publish the marked fonts, or the one under the cursor",
} as const satisfies Record<Section, string>;

/** Keys the face list handles itself; every other key is the screen's in list mode. */
const LIST_KEYS = new Set(["up", "down", "j", "k"]);

function buildView(terminal: TerminalScreen) {
  const { tui, renderer, palette, paint } = terminal;
  const header = new tui.TextRenderable(renderer, { content: "Loading the fonts inventory…" });
  const list = new tui.SelectRenderable(renderer, {
    flexGrow: 1,
    showDescription: false,
    showScrollIndicator: true,
    backgroundColor: "transparent",
    focusedBackgroundColor: "transparent",
  });
  const panel = buildPanel(terminal, " Private fonts ");
  const columns = new tui.TextRenderable(renderer, {
    content: HEADER_ROW,
    attributes: tui.TextAttributes.BOLD,
  });
  panel.add(columns);
  panel.add(list);
  const status = new tui.TextRenderable(renderer, { content: "" });
  const hints = new tui.TextRenderable(renderer, { content: HINTS.private });
  paint(() => {
    list.textColor = palette.text;
    list.focusedTextColor = palette.text;
    list.selectedBackgroundColor = palette.cursorBg;
    list.selectedTextColor = palette.text;
    columns.fg = palette.muted;
    hints.fg = palette.muted;
  });
  const { promptLabel, input, promptRow } = buildPrompt(terminal);
  mountColumn(terminal, [header, panel, status, hints, promptRow]);
  return { header, panel, columns, list, status, hints, promptLabel, input, promptRow };
}

/** A folder's fonts, each with its path relative to the folder, and the ones marked to publish. */
interface PickedFolder {
  readonly directory: string;
  readonly fonts: ReadonlyArray<FontFace>;
  /** Source file of each font, by its relative path. */
  readonly sources: ReadonlyMap<string, string>;
  marked: Set<string>;
}

interface ScreenState {
  /** False until the inventory has been read once; then `snapshot` undefined means none is stored. */
  loaded: boolean;
  /** Both sections are being read behind the screen. */
  loading: boolean;
  snapshot: InventorySnapshot | undefined;
  /** PostScript names installed on this Mac or PC; undefined elsewhere, or when the scan failed. */
  installed: Set<string> | undefined;
  view: InstallView;
  /** Archive paths of marked private faces. */
  marked: Set<string>;
  section: Section;
  /** The fontget list the source declares, or undefined with `publicNote` saying why. */
  publicList: FontgetList | undefined;
  /** What FontGet reports installed, by ID; undefined with `publicNote` saying why. */
  fontget: Map<string, ReadonlyArray<string>> | undefined;
  publicNote: string;
  /** FontGet IDs of marked public fonts, kept apart so no ID reaches `fonts remove`. */
  publicMarked: Set<string>;
  /** The folder the pick section lists; undefined outside it. */
  pick: PickedFolder | undefined;
  filter: string;
  prompt: "filter" | "publish" | undefined;
  message: string;
  failed: boolean;
}

interface Screen extends TerminalScreen {
  readonly view: ReturnType<typeof buildView>;
  readonly state: ScreenState;
  /** The load behind the screen; it stops when the screen closes. */
  readonly load: FiberHandle.FiberHandle;
}

const faces = (screen: Screen) => screen.state.snapshot?.inventory.faces ?? [];
const shown = ({ state }: Screen) =>
  visibleFaces(state.snapshot?.inventory.faces ?? [], state.filter, state.view, state.installed);
const current = (screen: Screen): FontFace | undefined =>
  shown(screen)[screen.view.list.getSelectedIndex()];
const shownPublic = ({ state }: Screen) =>
  visiblePublicFonts(state.publicList?.ids ?? [], state.filter, state.view, state.fontget);
const currentPublic = (screen: Screen): string | undefined =>
  shownPublic(screen)[screen.view.list.getSelectedIndex()];
const shownPicked = ({ state }: Screen) => visibleFaces(state.pick?.fonts ?? [], state.filter);
const currentPicked = (screen: Screen): FontFace | undefined =>
  shownPicked(screen)[screen.view.list.getSelectedIndex()];
/** PostScript names the archive holds, which the pick section marks with ✓. */
const archived = (screen: Screen) => new Set(faces(screen).map((face) => face.postscriptName));

function pickSummary(screen: Screen): string {
  const fonts = screen.state.pick?.fonts ?? [];
  const names = archived(screen);
  const held = fonts.filter((face) => names.has(face.postscriptName)).length;
  return `${fonts.length} fonts · ${held} already in the archive`;
}

function privateSummary(state: ScreenState): string {
  const inventory = state.snapshot?.inventory;
  if (!state.loaded) {
    return state.loading ? "Loading the inventory…" : "Inventory not loaded.";
  }
  if (inventory === undefined) {
    return "No private-fonts inventory is stored yet.";
  }
  return `${inventory.faces.length} faces · ${(inventory.archive.size / 1024 / 1024).toFixed(1)} MiB${installCounts(
    inventory.faces.map((face) => face.postscriptName),
    state.installed,
  )}`;
}

function publicSummary({ publicList, fontget, publicNote }: ScreenState): string {
  const list = publicList === undefined ? "" : `${publicList.ids.length} fonts`;
  const detail =
    publicNote === "" ? installCounts(publicList?.ids ?? [], fontget) : ` · ${publicNote}`;
  return `${list}${detail}`.replace(/^ · /, "");
}

function installCounts(
  keys: ReadonlyArray<string>,
  installed: { has: (key: string) => boolean } | undefined,
): string {
  if (installed === undefined) {
    return "";
  }
  const count = keys.filter((key) => installed.has(key)).length;
  return ` · ${count} installed · ${keys.length - count} missing`;
}

function headerContent(screen: Screen) {
  const { tui, palette, state } = screen;
  const tab = (section: Section, label: string) =>
    section === state.section
      ? tui.bold(tui.fg(palette.accent)(`[${label}]`))
      : tui.fg(palette.muted)(` ${label} `);
  const summary =
    state.section === "public"
      ? publicSummary(state)
      : state.section === "pick"
        ? pickSummary(screen)
        : privateSummary(state);
  return tui.t`${tui.bold(tui.fg(palette.accent)("Outfitting Manager fonts"))} ${tab("private", "Private")}${tab("public", "Public")} ${tui.fg(palette.muted)(summary)}`;
}

/** The list's name and what marks or narrows it, kept on the border so the header stays short. */
function panelTitle(state: ScreenState): string {
  const isPublic = state.section === "public";
  const marks =
    state.pick !== undefined ? state.pick.marked : isPublic ? state.publicMarked : state.marked;
  const parts = [
    state.pick !== undefined
      ? `Publish from ${state.pick.directory}`
      : isPublic
        ? `Public fonts (${state.publicList?.manifest ?? "fontget"})`
        : "Private fonts",
    marks.size > 0 ? `${marks.size} marked` : "",
    state.view === "all" || state.pick !== undefined ? "" : `showing ${state.view}`,
    state.filter === "" ? "" : `filter "${state.filter}"`,
    state.loading ? "updating" : "",
  ];
  return ` ${parts.filter((part) => part !== "").join(" · ")} `;
}

function listRows(screen: Screen): string[] {
  const { state } = screen;
  if (state.section === "public") {
    return shownPublic(screen).map((id) =>
      publicRow(id, state.publicMarked.has(id), state.fontget?.get(id)),
    );
  }
  if (state.pick !== undefined) {
    const { marked } = state.pick;
    const names = archived(screen);
    return shownPicked(screen).map((face) =>
      faceRow(face, marked.has(face.path), names.has(face.postscriptName)),
    );
  }
  return shown(screen).map((face) =>
    faceRow(face, state.marked.has(face.path), state.installed?.has(face.postscriptName) === true),
  );
}

function render(screen: Screen) {
  const { view, state, palette } = screen;
  view.header.content = headerContent(screen);
  const index = view.list.getSelectedIndex();
  const isPublic = state.section === "public";
  view.panel.title = panelTitle(state);
  view.columns.content = isPublic ? PUBLIC_HEADER_ROW : HEADER_ROW;
  view.hints.content = HINTS[state.section];
  view.list.options = listRows(screen).map((name) => ({ name, description: "" }));
  view.list.setSelectedIndex(
    Math.min(Math.max(index, 0), Math.max(view.list.options.length - 1, 0)),
  );
  view.status.content = state.message;
  view.status.fg = state.failed ? palette.error : palette.muted;
  view.promptRow.visible = state.prompt !== undefined;
  view.hints.visible = state.prompt === undefined;
  if (state.prompt === undefined) {
    view.list.focus();
    return;
  }
  view.promptLabel.content =
    state.prompt === "filter" ? "Filter: " : "Publish fonts from directory: ";
  view.input.focus();
}

function report(screen: Screen, message: string, failed = false) {
  screen.state.message = message;
  screen.state.failed = failed;
}

/** The folders installed fonts live in on this platform; undefined where none are checked. */
function fontDirectories(): string[] | undefined {
  if (process.platform === "darwin") {
    return macosFontDirectories();
  }
  return process.platform === "win32" ? windowsFontDirectories() : undefined;
}

/**
 * Reads which faces this machine has installed, by PostScript name as `report` does on macOS.
 * Linux is not checked.
 */
const scanInstalled = Effect.fn(function* (screen: Screen) {
  const directories = fontDirectories();
  if (directories === undefined) {
    return;
  }
  const scanned = yield* Effect.result(
    Effect.tryPromise({ try: (signal) => installedFonts(directories, signal), catch: toError }),
  );
  if (Result.isFailure(scanned)) {
    screen.state.installed = undefined;
    report(screen, `Could not check installed fonts: ${errorMessage(scanned.failure)}`, true);
    return;
  }
  screen.state.installed = new Set(scanned.success.postscriptNames);
});

/** Reads the inventory and what is installed, and reports why when it cannot. */
const loadInventory = Effect.fn(function* (screen: Screen) {
  // Reading the inventory prompts for missing sync credentials, which would draw under the
  // screen; refuse instead and name the commands that store them.
  const credentials = yield* configuredCredentials;
  if (credentials === undefined) {
    report(
      screen,
      "No sync Worker URL or token is stored. Run `outfitting-manager sync configure worker` and `sync configure token`, then press g.",
      true,
    );
    return;
  }
  const loaded = yield* pullInventory.pipe(
    Effect.provideService(SyncCredentials, Effect.succeed(credentials)),
    Effect.result,
  );
  if (Result.isFailure(loaded)) {
    report(screen, `Could not read the fonts inventory: ${errorMessage(loaded.failure)}`, true);
    return;
  }
  screen.state.loaded = true;
  screen.state.snapshot = loaded.success ?? undefined;
  const paths = new Set(faces(screen).map((face) => face.path));
  screen.state.marked = new Set([...screen.state.marked].filter((path) => paths.has(path)));
  yield* scanInstalled(screen);
});

const PUBLIC_PLATFORMS = { darwin: "macos", win32: "windows" } as const;

function publicPlatform(): "macos" | "windows" | undefined {
  return process.platform === "darwin" || process.platform === "win32"
    ? PUBLIC_PLATFORMS[process.platform]
    : undefined;
}

/**
 * Reads the fontget list the source declares and what FontGet reports installed. Failures go to
 * `publicNote`, shown in the public header, so they never hide the private section's status.
 */
const loadPublic = Effect.fn(function* (screen: Screen) {
  const { state } = screen;
  const platform = publicPlatform();
  if (platform === undefined) {
    state.publicNote = "Only macOS and Windows profiles declare a fontget list.";
    return;
  }
  const list = yield* Effect.result(tryPromise(() => declaredFontgetList(platform)));
  state.publicList = Result.isSuccess(list) ? list.success : undefined;
  if (Result.isFailure(list) || list.success === undefined) {
    state.publicNote = Result.isFailure(list)
      ? `Could not read the fontget list: ${errorMessage(list.failure)}`
      : "This profile declares no fonts manifest in config.toml.";
    return;
  }
  const installed = yield* Effect.result(installedFontgetFonts);
  state.fontget = Result.isSuccess(installed) ? installed.success : undefined;
  state.publicNote = Result.isFailure(installed)
    ? `Could not ask fontget what is installed: ${errorMessage(installed.failure)}`
    : installed.success === undefined
      ? "fontget is not on PATH."
      : "";
  const ids = new Set(list.success.ids);
  state.publicMarked = new Set([...state.publicMarked].filter((id) => ids.has(id)));
});

/** Reads both sections behind the screen, which keeps its keys and what it shows until then. */
const reload = Effect.fn(function* (screen: Screen) {
  const { state } = screen;
  report(screen, "");
  state.loading = true;
  yield* FiberHandle.run(
    screen.load,
    loadPublic(screen).pipe(
      Effect.andThen(() => loadInventory(screen)),
      Effect.exit,
      Effect.map((loaded) => {
        state.loading = false;
        if (Exit.isFailure(loaded)) {
          report(screen, `Could not load fonts: ${errorMessage(Cause.squash(loaded.cause))}`, true);
        }
        render(screen);
      }),
    ),
  );
  return false;
});

/**
 * Runs `argv` in a panel over the screen, then reloads both sections and reports how it ended. Resolves
 * to its exit code, or to undefined when the user quit instead of returning.
 */
const runAndReload = Effect.fn(function* (
  screen: Screen,
  argv: ReadonlyArray<string>,
  label: string,
  reportsStatus: boolean,
) {
  // A load that ends now would take the keyboard from the command.
  yield* FiberHandle.clear(screen.load);
  const code = yield* runInPanel(screen, argv, { label, returnTo: "fonts", reportsStatus });
  if (code !== undefined) {
    yield* reload(screen);
    // Stays unless the reload fails, which has its own message.
    report(screen, code === 0 ? `${label} finished.` : `${label} exited with ${code}.`, code !== 0);
  }
  return code;
});

/** Runs `outfitting-manager <args>`, from the binary or from source as this run was started. */
const runSelf = (screen: Screen, args: ReadonlyArray<string>) =>
  runAndReload(
    screen,
    [...selfInvocation(), ...args],
    `outfitting-manager ${args.join(" ")}`,
    true,
  ).pipe(Effect.map((code) => code === undefined));

const stay = (change?: () => void) =>
  Effect.sync(() => {
    change?.();
    return false;
  });

function toggled(marked: ReadonlySet<string>, key: string | undefined): Set<string> {
  const next = new Set(marked);
  if (key !== undefined && !next.delete(key)) {
    next.add(key);
  }
  return next;
}

function toggleCurrent(screen: Screen) {
  const { state } = screen;
  if (state.section === "public") {
    state.publicMarked = toggled(state.publicMarked, currentPublic(screen));
  } else {
    state.marked = toggled(state.marked, current(screen)?.path);
  }
}

function switchSection(screen: Screen) {
  return stay(() => {
    screen.state.section = screen.state.section === "private" ? "public" : "private";
    screen.view.list.setSelectedIndex(0);
  });
}

/** Runs `fontget add` on the marked public fonts, or the one under the cursor. */
const addPublic = Effect.fn(function* (screen: Screen) {
  const { state } = screen;
  if (state.section !== "public") {
    report(screen, "a adds public fonts with fontget; press tab to switch.", true);
    return false;
  }
  const fontget = Bun.which("fontget");
  const ids = chosenKeys(state.publicMarked, currentPublic(screen));
  if (fontget === null || ids.length === 0) {
    report(screen, fontget === null ? "fontget is not on PATH." : "", fontget === null);
    return false;
  }
  const code = yield* runAndReload(
    screen,
    [fontget, "add", ...ids],
    `fontget add ${ids.join(" ")}`,
    false,
  );
  if (code === 0) {
    state.publicMarked = new Set();
  }
  return code === undefined;
});

/** Keys that act on the private archive say so in the public section instead. */
function privateOnly(action: (screen: Screen) => ReturnType<typeof runSelf>) {
  return (screen: Screen) => {
    if (screen.state.section === "private") {
      return action(screen);
    }
    return stay(() =>
      report(screen, "That key works on private fonts; press tab to switch.", true),
    );
  };
}

function markFamily(screen: Screen) {
  const face = current(screen);
  if (face !== undefined) {
    screen.state.marked = toggleFamily(faces(screen), screen.state.marked, face);
  }
}

function openFilter(screen: Screen) {
  return stay(() => {
    screen.state.prompt = "filter";
    screen.view.input.value = screen.state.filter;
  });
}

function openPublish(screen: Screen) {
  return stay(() => {
    screen.state.prompt = "publish";
    report(screen, "tab completes a folder · enter lists its fonts to pick · esc cancels");
  });
}

/** Shows all faces, then the installed ones, then the missing ones. */
function cycleView(screen: Screen) {
  return stay(() => {
    const { state } = screen;
    const known = state.section === "public" ? state.fontget : state.installed;
    if (state.loading && known === undefined) {
      report(screen, "Installed fonts are still loading.");
      return;
    }
    if (state.section === "public" && state.fontget === undefined) {
      report(screen, state.publicNote || "fontget did not report installed fonts.", true);
      return;
    }
    if (state.section === "private" && state.installed === undefined) {
      report(
        screen,
        fontDirectories() === undefined
          ? "Installed private fonts are only checked on macOS and Windows."
          : "Installed fonts could not be read; press g to try again.",
        true,
      );
      return;
    }
    screen.state.view = NEXT_VIEW[screen.state.view];
    screen.view.list.setSelectedIndex(0);
  });
}

function removeMarked(screen: Screen) {
  const paths = chosenKeys(screen.state.marked, current(screen)?.path);
  return paths.length === 0 ? stay() : runSelf(screen, ["fonts", "remove", ...paths]);
}

/**
 * Lists the fonts in `path`, a folder or one font file, to pick from; stays in the private list
 * with the reason when it holds none. Each face is read from the file's header only.
 */
const openPicker = Effect.fn(function* (screen: Screen, path: string) {
  report(screen, `Reading fonts in ${path}…`);
  render(screen);
  const found = yield* Effect.result(tryPromise(() => findFontFiles([path])));
  if (Result.isFailure(found)) {
    report(screen, `Could not read ${path}: ${errorMessage(found.failure)}`, true);
    return false;
  }
  const { fonts, skipped } = found.success;
  const read = yield* tryPromise(() =>
    Promise.all(
      fonts.map((font) =>
        readFontFileNames(font.sourcePath).then(
          (names): FontFace => ({ ...names, path: font.relativePath }),
          () => undefined,
        ),
      ),
    ),
  );
  const listed = read.filter((face) => face !== undefined);
  if (listed.length === 0) {
    const holds = skipped.length === 0 ? "" : ` It holds ${describeFiles(skipped)}.`;
    report(screen, `No OpenType fonts in ${path}.${holds}`, true);
    return false;
  }
  screen.state.pick = {
    directory: path,
    fonts: listed.toSorted(
      (left, right) =>
        left.family.localeCompare(right.family) ||
        left.style.localeCompare(right.style) ||
        left.path.localeCompare(right.path),
    ),
    sources: new Map(fonts.map((font) => [font.relativePath, font.sourcePath])),
    marked: new Set(),
  };
  screen.state.section = "pick";
  screen.state.filter = "";
  screen.view.list.setSelectedIndex(0);
  const unreadable = fonts.length - listed.length;
  report(
    screen,
    unreadable === 0 ? "" : `${unreadable} font files could not be read and are not listed.`,
    unreadable > 0,
  );
  return false;
});

function leavePicker(screen: Screen) {
  return stay(() => {
    screen.state.pick = undefined;
    screen.state.section = "private";
    screen.state.filter = "";
    screen.view.list.setSelectedIndex(0);
    report(screen, "");
  });
}

function pickMarks(screen: Screen, change: (pick: PickedFolder) => Set<string>) {
  return stay(() => {
    const { pick } = screen.state;
    if (pick !== undefined) {
      pick.marked = change(pick);
    }
  });
}

const markPicked = (screen: Screen) =>
  pickMarks(screen, (pick) => toggled(pick.marked, currentPicked(screen)?.path));

/** Marks every font the filter shows, or clears them when all are marked already. */
function toggleShown(screen: Screen, pick: PickedFolder): Set<string> {
  const paths = shownPicked(screen).map((face) => face.path);
  const next = new Set(pick.marked);
  const allMarked = paths.every((path) => next.has(path));
  for (const path of paths) {
    if (allMarked) {
      next.delete(path);
    } else {
      next.add(path);
    }
  }
  return next;
}

/** Runs `fonts publish` on the marked fonts, or the one under the cursor, and clears the marks. */
const publishPicked = Effect.fn(function* (screen: Screen) {
  const { pick } = screen.state;
  const chosen = pick === undefined ? [] : chosenKeys(pick.marked, currentPicked(screen)?.path);
  if (pick === undefined || chosen.length === 0) {
    return false;
  }
  const files = chosen.map((path) => pick.sources.get(path) ?? path);
  const label = `outfitting-manager fonts publish (${files.length === 1 ? chosen[0] : `${files.length} fonts`} from ${pick.directory})`;
  const code = yield* runAndReload(
    screen,
    [...selfInvocation(), "fonts", "publish", ...files],
    label,
    true,
  );
  if (code === 0) {
    pick.marked = new Set();
  }
  return code === undefined;
});

/** What each key does while picking fonts to publish. */
const PICK_ACTIONS = new Map<string, (screen: Screen) => ReturnType<typeof runSelf>>([
  ["q", leavePicker],
  ["escape", leavePicker],
  ["space", markPicked],
  ["return", markPicked],
  ["linefeed", markPicked],
  [
    "f",
    (screen) =>
      pickMarks(screen, (pick) => {
        const face = currentPicked(screen);
        return face === undefined ? pick.marked : toggleFamily(pick.fonts, pick.marked, face);
      }),
  ],
  ["a", (screen) => pickMarks(screen, (pick) => toggleShown(screen, pick))],
  ["/", openFilter],
  ["slash", openFilter],
  ["p", publishPicked],
  ["g", reload],
]);

/** What each key does in list mode. Each action yields true to leave the screen. */
const LIST_ACTIONS = new Map<string, (screen: Screen) => ReturnType<typeof runSelf>>([
  ["q", () => Effect.succeed(true)],
  ["escape", () => Effect.succeed(true)],
  ["tab", switchSection],
  ["space", (screen) => stay(() => toggleCurrent(screen))],
  ["return", (screen) => stay(() => toggleCurrent(screen))],
  ["linefeed", (screen) => stay(() => toggleCurrent(screen))],
  ["f", privateOnly((screen) => stay(() => markFamily(screen)))],
  ["/", openFilter],
  ["slash", openFilter],
  ["i", cycleView],
  ["a", addPublic],
  ["p", privateOnly(openPublish)],
  ["d", privateOnly(removeMarked)],
  ["r", privateOnly((screen) => runSelf(screen, ["fonts", "repopulate"]))],
  ["e", privateOnly((screen) => runSelf(screen, ["fonts", "configure-endpoint"]))],
  ["c", privateOnly((screen) => runSelf(screen, ["fonts", "configure-credentials"]))],
  ["g", reload],
]);

/** Leaves the prompt. Escaping the filter prompt also clears the filter. */
function closePrompt(screen: Screen) {
  if (screen.state.prompt === "filter") {
    screen.state.filter = "";
  } else {
    report(screen, "");
  }
  screen.state.prompt = undefined;
  screen.view.input.value = "";
}

function onKey(screen: Screen, key: KeyEvent) {
  if (key.ctrl && key.name === "c") {
    return Effect.succeed(true);
  }
  if (screen.state.prompt === "publish" && key.name === "tab") {
    return completePrompt(screen);
  }
  if (screen.state.prompt !== undefined) {
    return stay(() => closePrompt(screen));
  }
  const actions = screen.state.section === "pick" ? PICK_ACTIONS : LIST_ACTIONS;
  return actions.get(key.name)?.(screen) ?? stay();
}

function onSubmit(screen: Screen, value: string) {
  const { prompt } = screen.state;
  screen.state.prompt = undefined;
  screen.view.input.value = "";
  if (prompt === "filter") {
    return stay(() => {
      screen.state.filter = value.trim();
      screen.view.list.setSelectedIndex(0);
    });
  }
  report(screen, "");
  const directory = typedDirectory(value, process.platform === "win32");
  return directory === "" ? stay() : openPicker(screen, directory);
}

/** The prompt's path completed in place, with the matching folders in the status line. */
const completePrompt = Effect.fn(function* (screen: Screen) {
  const { input } = screen.view;
  const completion = yield* tryPromise(() =>
    completeDirectory(input.value, process.platform === "win32"),
  );
  if (completion.value !== input.value) {
    input.value = completion.value;
    input.cursorOffset = completion.value.length;
  }
  const { folders } = completion;
  report(
    screen,
    folders.length === 0
      ? "No folder matches."
      : folders.length === 1
        ? ""
        : fitLine(folders, (process.stdout.columns ?? 100) - 2),
    folders.length === 0,
  );
  return false;
});

/** In list mode the screen owns every key but navigation; in a prompt, only the ones it handles. */
function ownsKey({ state }: Screen, key: KeyEvent): boolean {
  if (state.prompt === undefined) {
    return !LIST_KEYS.has(key.name) || key.ctrl;
  }
  return (
    key.name === "escape" ||
    (key.ctrl && key.name === "c") ||
    (state.prompt === "publish" && key.name === "tab")
  );
}

/** The fonts screen: the inventory as a list, with the fonts commands as keys. */
export const fontsScreen = Effect.gen(function* () {
  const terminal = yield* openScreen;
  const screen: Screen = {
    ...terminal,
    view: buildView(terminal),
    load: yield* FiberHandle.make(),
    state: {
      loaded: false,
      loading: false,
      snapshot: undefined,
      installed: undefined,
      view: "all",
      marked: new Set(),
      section: "private",
      publicList: undefined,
      fontget: undefined,
      publicNote: "",
      publicMarked: new Set(),
      pick: undefined,
      filter: "",
      prompt: undefined,
      message: "",
      failed: false,
    },
  };
  routeInput(screen, [screen.view.input], (key) => ownsKey(screen, key));
  yield* reload(screen);
  yield* runScreen(screen, {
    idle: "Browsing fonts",
    render: () => render(screen),
    onKey: (key) => onKey(screen, key),
    onSubmit: (value) => onSubmit(screen, value),
  });
}).pipe(Effect.scoped);
