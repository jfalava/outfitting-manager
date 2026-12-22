import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** `path` with a leading `~` replaced by the home directory, as a shell does. */
export const fromHome = (path: string) => path.replace(/^~(?=$|[/\\])/, homedir());

/**
 * The words in a typed line, split as a shell does: quotes keep spaces in a word, and so do
 * backslashes, except on Windows, where they separate folders.
 */
export function typedWords(value: string, windows: boolean): string[] {
  const words = windows
    ? value.match(/(?:"[^"]*"?|'[^']*'?|[^\s"'])+/g)
    : value.match(/(?:"[^"]*"?|'[^']*'?|\\.|[^\s"'\\])+/g);
  return (words ?? []).map((word) =>
    fromHome(
      word.replaceAll(
        windows ? /"([^"]*)"?|'([^']*)'?/g : /"([^"]*)"?|'([^']*)'?|\\(.)/g,
        (_match, double?: string, single?: string, escaped?: string) =>
          double ?? single ?? escaped ?? "",
      ),
    ),
  );
}

/**
 * The directory in a typed or pasted path. A folder dragged into a terminal arrives quoted
 * (`'/a b'`, `"C:\a b"`) or, on macOS and Linux, with backslash escapes (`/a\ b`); a leading
 * `~` is the home directory. The closing quote may be missing, as while typing. Windows paths
 * keep their backslashes.
 */
export function typedDirectory(value: string, windows: boolean): string {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*?)\1?$/s.exec(trimmed);
  const path =
    quoted !== null ? quoted[2]! : windows ? trimmed : trimmed.replaceAll(/\\(.)/g, "$1");
  return fromHome(path);
}

/** The folders in `directory`, following links to folders; none when it cannot be read. */
async function folderNames(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const names: string[] = [];
  for (const entry of entries) {
    const linked =
      entry.isSymbolicLink() &&
      (await stat(join(directory, entry.name)).then(
        (target) => target.isDirectory(),
        () => false,
      ));
    if (entry.isDirectory() || linked) {
      names.push(entry.name);
    }
  }
  return names.toSorted((left, right) => left.localeCompare(right));
}

/**
 * Completes the last folder of a typed path, as a shell's Tab does: one match completes with a
 * separator, several extend to their common start. `folders` lists the matches, or every folder
 * when the path ends in a separator. An empty prompt, or only a quote, starts at the home folder;
 * hidden folders match only a name that starts with a dot. macOS and Windows match without case.
 * The value comes back as `typedDirectory` reads it: unquoted, with a backslash in a name escaped.
 */
export async function completeDirectory(
  value: string,
  windows: boolean,
): Promise<{ readonly value: string; readonly folders: ReadonlyArray<string> }> {
  const separator = windows ? "\\" : "/";
  const typed = typedDirectory(value, windows) === "" ? `~${separator}` : value.trim();
  const path = typedDirectory(typed, windows);
  const partial = /[^/\\]*$/.exec(path)![0];
  let prefix = path.slice(0, path.length - partial.length);
  const fold = (name: string) => (process.platform === "linux" ? name : name.toLowerCase());
  const folders = (await folderNames(prefix === "" ? "." : prefix)).filter(
    (name) =>
      fold(name).startsWith(fold(partial)) && (partial.startsWith(".") || !name.startsWith(".")),
  );
  if (typed.startsWith("~") && prefix.startsWith(homedir())) {
    prefix = `~${prefix.slice(homedir().length)}`;
  }
  const escaped = (completed: string) =>
    windows ? completed : completed.replaceAll("\\", String.raw`\\`);
  const [first] = folders;
  if (first === undefined) {
    return { value, folders };
  }
  if (folders.length === 1) {
    return { value: escaped(`${prefix}${first}${separator}`), folders };
  }
  let common = first.length;
  for (const name of folders) {
    while (fold(name.slice(0, common)) !== fold(first.slice(0, common))) {
      common -= 1;
    }
  }
  return {
    value: escaped(`${prefix}${common > partial.length ? first.slice(0, common) : partial}`),
    folders,
  };
}

/** `names` joined on one line of `width` columns, ending in how many did not fit. */
export function fitLine(names: ReadonlyArray<string>, width: number): string {
  let line = "";
  for (const [index, name] of names.entries()) {
    const rest = names.length - index - 1;
    const next = line === "" ? name : `${line}  ${name}`;
    const more = rest === 0 ? "" : `  … ${rest} more`;
    if (next.length + more.length > width && line !== "") {
      return `${line}  … ${names.length - index} more`;
    }
    line = next;
  }
  return line;
}
