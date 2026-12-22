import { Context, Option, Predicate } from "effect";
import { CommandSpec } from "effect/cli";
import type { Command } from "effect/cli";

import { fromHome, typedDirectory, typedWords } from "@/tui/paths";

/** The running CLI's own root command, so a command can list the others without importing them. */
export class RootCommand extends Context.Service<RootCommand, Command.Command.Any>()(
  "outfitting/RootCommand",
) {}

/** One input of a command, as the form shows it. */
export interface Field {
  /** What the form and the command line call it: `job` for an argument, `--job` for a flag. */
  readonly label: string;
  readonly argument: boolean;
  readonly type: "toggle" | "choice" | "path" | "text";
  readonly choices: ReadonlyArray<string>;
  readonly description: string;
  readonly required: boolean;
  /** Takes several values, typed as words in one line. */
  readonly variadic: boolean;
}

export interface CommandNode {
  /** Command names from the root down, without the program's name. */
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly description: string;
  readonly fields: ReadonlyArray<Field>;
  /** The commands of a group; empty for a command that runs. */
  readonly children: ReadonlyArray<CommandNode>;
}

/** What the form holds, by field label. A toggle that is on holds "true". */
export type FieldValues = ReadonlyMap<string, string>;

/** This screen itself, and the sample gallery, which takes other commands' names as input. */
const LEFT_OUT = new Set(["tui", "debug output"]);

/**
 * Flags the form leaves out: a token would show in the process list, where OUTFITTING_SYNC_TOKEN
 * does not, and credentials on stdin need a pipe instead of the terminal.
 */
const LEFT_OUT_FLAGS = new Set(["provision --token", "report --credentials-stdin"]);

function fieldType(type: CommandSpec.Type): Field["type"] {
  if (Predicate.isTagged(type, "Boolean")) {
    return "toggle";
  }
  if (Predicate.isTagged(type, "Choice")) {
    return "choice";
  }
  return Predicate.isTagged(type, "Path") ? "path" : "text";
}

function toField(input: CommandSpec.Flag | CommandSpec.Argument, argument: boolean): Field {
  return {
    label: argument ? input.name : `--${input.name}`,
    argument,
    type: fieldType(input.type),
    choices: Predicate.isTagged(input.type, "Choice") ? input.type.values : [],
    description: input.description ?? "",
    required: input.required && input.fallbacks.length === 0,
    variadic: input.variadic !== undefined,
  };
}

/** The commands below `root` as the screen lists them. A group with nothing to list is left out. */
export function commandNodes(root: Command.Command.Any): ReadonlyArray<CommandNode> {
  const below = (parent: ReadonlyArray<string>): ReadonlyArray<CommandNode> => {
    const { subcommands } = Option.getOrThrow(CommandSpec.resolve(root, parent, { builtIns: [] }));
    return subcommands
      .filter((command) => !command.unlisted)
      .flatMap((command) => {
        const names = [...parent, command.name];
        const path = names.slice(1).join(" ");
        const spec = Option.getOrThrow(CommandSpec.resolve(root, names, { builtIns: [] }));
        const children = below(names);
        if (LEFT_OUT.has(path) || (spec.subcommands.length > 0 && children.length === 0)) {
          return [];
        }
        const fields = [
          ...spec.arguments.map((input) => toField(input, true)),
          ...spec.flags.filter((flag) => !flag.hidden).map((input) => toField(input, false)),
        ];
        return [
          {
            path,
            name: command.name,
            depth: parent.length - 1,
            description: command.description ?? "",
            fields:
              children.length > 0
                ? []
                : fields.filter((field) => !LEFT_OUT_FLAGS.has(`${path} ${field.label}`)),
            children,
          },
        ];
      });
  };
  return below([root.name]);
}

/** Every command that runs in `nodes`, without the groups. */
export function runnable(nodes: ReadonlyArray<CommandNode>): ReadonlyArray<CommandNode> {
  return nodes.flatMap((node) => (node.children.length === 0 ? [node] : runnable(node.children)));
}

/** The commands `filter` finds: by name, or by description when no name matches. */
export function matching(
  nodes: ReadonlyArray<CommandNode>,
  filter: string,
): ReadonlyArray<CommandNode> {
  const needle = filter.trim().toLowerCase();
  const commands = runnable(nodes);
  const named = commands.filter((node) => node.path.includes(needle));
  return named.length > 0
    ? named
    : commands.filter((node) => node.description.toLowerCase().includes(needle));
}

/**
 * The rows of the list, top to bottom: every top-level entry, and what is inside the `opened`
 * groups. A filter shows only the commands it finds and opens every group that holds one.
 */
export function visibleNodes(
  nodes: ReadonlyArray<CommandNode>,
  opened: ReadonlySet<string>,
  filter: string,
): ReadonlyArray<CommandNode> {
  if (filter.trim() === "") {
    return nodes.flatMap((node) => [
      node,
      ...(opened.has(node.path) ? visibleNodes(node.children, opened, "") : []),
    ]);
  }
  const found = new Set(matching(nodes, filter));
  const holding = (level: ReadonlyArray<CommandNode>): ReadonlyArray<CommandNode> =>
    level.flatMap((node) => {
      const inside = holding(node.children);
      return inside.length > 0 || found.has(node) ? [node, ...inside] : [];
    });
  return holding(nodes);
}

/** What `field` passes to the command: nothing when it is empty or off. */
function fieldArguments(field: Field, value: string, windows: boolean): ReadonlyArray<string> {
  if (value.trim() === "") {
    return [];
  }
  if (field.type === "toggle") {
    return [field.label];
  }
  const values = field.variadic
    ? typedWords(value, windows)
    : [field.type === "path" ? typedDirectory(value, windows) : fromHome(value.trim())];
  return field.argument ? values : values.map((one) => `${field.label}=${one}`);
}

/**
 * The arguments that run `node` with `values`. Flags join their value with `=` and arguments
 * follow `--`, so a value that starts with a dash is never read as a flag.
 */
export function commandArguments(
  node: CommandNode,
  values: FieldValues,
  windows: boolean,
): ReadonlyArray<string> {
  const of = (argument: boolean) =>
    node.fields
      .filter((field) => field.argument === argument)
      .flatMap((field) => fieldArguments(field, values.get(field.label) ?? "", windows));
  const positional = of(true);
  return [
    ...node.path.split(" "),
    ...of(false),
    ...(positional.length === 0 ? [] : ["--", ...positional]),
  ];
}

const posixWord = (word: string) =>
  /^[\w./:@%+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;

/**
 * PowerShell splits a bare word that starts with a dash at a dot or colon, and reads a leading `@`
 * as a variable. It takes curly single quotes for straight ones. Windows PowerShell 5.1 also lets
 * a backslash at the end of a word with spaces escape the closing quote, so that one is dropped;
 * a folder's path means the same without it.
 */
const powershellWord = (word: string) =>
  /^(?:\w[\w./:+=-]*|-[\w/=-]*)$/.test(word)
    ? word
    : `'${word.replace(/(?<=\s.*)\\+$/s, "").replaceAll(/['\u2018-\u201B]/g, "$&$&")}'`;

/** `args` as a line to paste in a shell: PowerShell on Windows, a POSIX shell elsewhere. */
export const shellLine = (args: ReadonlyArray<string>, windows: boolean): string =>
  args.map(windows ? powershellWord : posixWord).join(" ");

/**
 * Why `node` cannot run with `values` yet, and the field to fix. Arguments go by position, so
 * one that is set needs the ones before it.
 */
export function missingValue(
  node: CommandNode,
  values: FieldValues,
): { readonly field: number; readonly message: string } | undefined {
  const empty = (field: Field) => (values.get(field.label) ?? "").trim() === "";
  const required = node.fields.findIndex((field) => field.required && empty(field));
  if (required >= 0) {
    return { field: required, message: `${node.fields[required]!.label} is required.` };
  }
  const last = node.fields.findLastIndex((field) => field.argument && !empty(field));
  const gap = node.fields.findIndex((field, index) => index < last && empty(field));
  return gap < 0
    ? undefined
    : {
        field: gap,
        message: `Set ${node.fields[gap]!.label} before ${node.fields[last]!.label}.`,
      };
}
