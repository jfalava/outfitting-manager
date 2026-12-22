import type { StyledText, TextChunk, TextRenderable } from "@opentui/core";

import type { TerminalScreen } from "@/tui/screen";

/** Columns of the name in every list; what follows it starts at the same place. */
export const NAME_WIDTH = 28;
/** Columns around a row's text: margins, borders, padding, the cursor and the scroll bar. */
export const ROW_MARGIN = 9;

export const shorten = (text: string, width: number) =>
  text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;

/** A scrolling list of styled rows that keeps the row under the cursor in view. */
export function buildRows({ tui, renderer, palette }: TerminalScreen) {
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

/** Styled rows in the screen's palette: a cursor column, a padded name, then the rest. */
export function painter({ tui, palette }: Pick<TerminalScreen, "tui" | "palette">) {
  const accent = (text: string) => tui.fg(palette.accent)(text);
  const muted = (text: string) => tui.fg(palette.muted)(text);
  const plain = (text: string) => tui.fg(palette.text)(text);
  return {
    accent,
    muted,
    plain,
    warning: (text: string) => tui.fg(palette.warning)(text),
    strong: (text: string) => tui.bold(plain(text)),
    row: (selected: boolean, name: ReadonlyArray<TextChunk>, rest: ReadonlyArray<TextChunk>) => {
      const width = name.reduce((sum, chunk) => sum + chunk.text.length, 0);
      const padding = " ".repeat(Math.max(1, NAME_WIDTH - width));
      return new tui.StyledText([accent(selected ? "▶ " : "  "), ...name, plain(padding), ...rest]);
    },
  };
}
