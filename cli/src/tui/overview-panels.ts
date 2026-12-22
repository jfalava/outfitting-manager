import type { ReportLine } from "@/report/display";
import type { Overview, OverviewRow } from "@/tui/overviews";
import { buildRows, NAME_WIDTH, painter, ROW_MARGIN, shorten } from "@/tui/rows";
import { buildPanel } from "@/tui/screen";
import type { TerminalScreen } from "@/tui/screen";
import { ui } from "@/ui";

/** Columns of the note between a row's name and its summary. */
const NOTE_WIDTH = 24;

/** What an overview screen holds: its rows once they were read, or why they were not. */
export interface OverviewState {
  readonly loading: boolean;
  readonly error: string;
  readonly overview: Overview | undefined;
  /** Name of the row under the cursor. */
  readonly cursor: string;
}

/** The row under the cursor: the first one when the last read no longer has it. */
export function overviewCursor({ overview, cursor }: OverviewState): number {
  return Math.max(0, overview?.rows.findIndex(({ name }) => name === cursor) ?? 0);
}

/** A list of machines or jobs, over a panel with everything known about the selected one. */
export function buildOverviewPanels(terminal: TerminalScreen) {
  const { tui, renderer, palette, paint } = terminal;
  const { muted, plain, warning, row } = painter(terminal);

  const list = buildPanel(terminal, "");
  list.minHeight = 3;
  const rows = buildRows(terminal);
  /** Shown in place of the rows until there are some. */
  const message = new tui.TextRenderable(renderer, { content: "", wrapMode: "word" });
  list.add(rows.box);
  list.add(message);

  const detail = buildPanel(terminal, "");
  detail.minHeight = 3;
  // Takes the room the list leaves, however long its text is.
  detail.flexBasis = 0;
  const scroll = new tui.ScrollBoxRenderable(renderer, { flexGrow: 1, minHeight: 1 });
  scroll.focusable = false;
  detail.add(scroll);
  let drawn: OverviewRow | undefined;
  /** The drawn lines have the colors of the palette before. */
  let stale = false;
  paint(() => {
    stale = true;
  });

  const listRow = ({ name, note, summary, warns }: OverviewRow, selected: boolean) => {
    const room = renderer.width - NAME_WIDTH - NOTE_WIDTH - ROW_MARGIN;
    const quiet = selected ? plain : muted;
    return row(
      selected,
      [plain(shorten(name, NAME_WIDTH - 2))],
      [
        quiet(shorten(note, NOTE_WIDTH - 2).padEnd(NOTE_WIDTH)),
        (warns ? warning : quiet)(shorten(summary, room)),
      ],
    );
  };

  /** A line that wraps under its own text, beside the column its warning sign is in. */
  const detailLine = ({ text, warns, age }: ReportLine) => {
    const line = new tui.BoxRenderable(renderer, { flexDirection: "row", flexShrink: 0 });
    const sign = warns === undefined ? "" : ui.glyphs.warning;
    line.add(new tui.TextRenderable(renderer, { content: sign, width: 2, fg: palette.warning }));
    line.add(
      new tui.TextRenderable(renderer, {
        content: new tui.StyledText([
          (warns === undefined ? plain : warning)(text),
          muted(age === undefined ? "" : ` · ${age}`),
        ]),
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        wrapMode: "word",
      }),
    );
    return line;
  };

  const drawDetail = (selected: OverviewRow) => {
    if (selected === drawn && !stale) {
      return;
    }
    stale = false;
    if (selected.name !== drawn?.name) {
      scroll.scrollTo(0);
    }
    drawn = selected;
    detail.title = ` ${selected.title} `;
    for (const line of scroll.getChildren()) {
      line.destroyRecursively();
    }
    for (const line of selected.detail) {
      scroll.add(detailLine(line));
    }
  };

  const drawRows = (state: OverviewState, found: ReadonlyArray<OverviewRow>) => {
    const { loading, error, overview } = state;
    const cursor = overviewCursor(state);
    rows.box.visible = found.length > 0;
    rows.fit(found.length);
    rows.draw(
      found.map((one, index) => listRow(one, index === cursor)),
      cursor,
    );
    message.visible = found.length === 0;
    message.fg = error === "" ? palette.muted : palette.error;
    message.content = error || (loading ? "Loading…" : (overview?.empty ?? ""));
  };

  return {
    list,
    detail,
    /** Moves the detail text by `lines`, for a report taller than its panel. */
    scroll: (lines: number) => scroll.scrollBy(lines),
    draw(name: string, state: OverviewState, formOpen: boolean) {
      const { overview, loading } = state;
      const found = overview?.rows ?? [];
      const selected = found[overviewCursor(state)];
      list.title = ` ${overview?.title ?? name}${loading ? " · updating" : ""} `;
      list.borderColor = formOpen ? palette.muted : palette.accent;
      drawRows(state, found);
      // The form takes the detail's place.
      detail.visible = selected !== undefined && !formOpen;
      // Over the detail the list is as tall as its rows, up to half the screen.
      list.flexGrow = detail.visible ? 0 : 1;
      list.flexShrink = detail.visible ? 0 : 1;
      list.maxHeight = detail.visible ? "50%" : "100%";
      if (selected !== undefined) {
        drawDetail(selected);
      }
    },
  };
}
