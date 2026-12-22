import { homedir } from "node:os";

import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { describe, expect, test } from "vitest";

import { makeNixosRootCommand } from "@/cli/nixos";
import {
  commandArguments,
  commandNodes,
  matching,
  missingValue,
  runnable,
  shellLine,
  visibleNodes,
} from "@/tui/command-tree";
import { typedWords } from "@/tui/paths";

const run = () => Effect.void;
const describeAs = (text: string) => Command.withDescription(text);
const root = Command.make("tool").pipe(
  Command.withSubcommands([
    Command.make("status", {}, run).pipe(describeAs("Show the machine.")),
    Command.make("source").pipe(
      Command.withSubcommands([Command.make("path", {}, run).pipe(describeAs("Print a folder."))]),
    ),
    Command.make("backups").pipe(
      Command.withSharedFlags({ profile: Flag.String("profile").pipe(Flag.optional) }),
      Command.withSubcommands([
        Command.make(
          "restore",
          {
            job: Argument.String("job"),
            destination: Argument.Directory("destination").pipe(Argument.optional),
            note: Argument.String("note").pipe(Argument.optional),
            force: Flag.Boolean("force").pipe(Flag.withDefault(false)),
          },
          run,
        ).pipe(describeAs("Bring files back.")),
        Command.make("secrets").pipe(
          Command.withSubcommands([Command.make("set", {}, run).pipe(describeAs("Store one."))]),
        ),
      ]),
    ),
    Command.make("debug").pipe(Command.withSubcommands([Command.make("output", {}, run)])),
    Command.make("internal", {}, run).pipe(Command.unlisted),
    Command.make("tui", {}, run),
  ]),
);
const nodes = commandNodes(root);
const paths = (list: ReadonlyArray<{ readonly path: string }>) => list.map((node) => node.path);
const restore = runnable(nodes).find((node) => node.path === "backups restore")!;

describe("the list", () => {
  test("starts with every group closed, also one that holds a single command", () => {
    expect(paths(visibleNodes(nodes, new Set(), ""))).toEqual(["status", "source", "backups"]);
  });

  test("opens groups in place, and an inner group only inside an open one", () => {
    expect(paths(visibleNodes(nodes, new Set(["source", "backups secrets"]), ""))).toEqual([
      "status",
      "source",
      "source path",
      "backups",
    ]);
    expect(paths(visibleNodes(nodes, new Set(["backups", "backups secrets"]), ""))).toEqual([
      "status",
      "source",
      "backups",
      "backups restore",
      "backups secrets",
      "backups secrets set",
    ]);
  });

  test("a filter opens the groups around what it finds and hides the rest", () => {
    expect(paths(visibleNodes(nodes, new Set(["source"]), " SET "))).toEqual([
      "backups",
      "backups secrets",
      "backups secrets set",
    ]);
    expect(visibleNodes(nodes, new Set(), "nothing like it")).toEqual([]);
  });

  test("descriptions count only when no name matches", () => {
    expect(paths(matching(nodes, "restore"))).toEqual(["backups restore"]);
    expect(paths(matching(nodes, "folder"))).toEqual(["source path"]);
    expect(paths(matching(nodes, "s"))).not.toContain("tui");
  });
});

test("the form leaves out a token and credentials on stdin", () => {
  const flags = runnable(commandNodes(makeNixosRootCommand("1.0.0"))).flatMap((node) =>
    node.fields.map((field) => `${node.path} ${field.label}`),
  );
  expect(flags).toContain("provision --domain");
  expect(flags).not.toContain("provision --token");
  expect(flags).toContain("report --push");
  expect(flags).not.toContain("report --credentials-stdin");
});

describe("the command line", () => {
  test("joins flags to their value and puts arguments after --", () => {
    const values = new Map([
      ["job", "-odd"],
      ["destination", "~/My Files"],
      ["--force", "true"],
      ["--profile", " work "],
    ]);
    expect(commandArguments(restore, values, false)).toEqual([
      "backups",
      "restore",
      "--force",
      "--profile=work",
      "--",
      "-odd",
      `${homedir()}/My Files`,
    ]);
    expect(commandArguments(restore, new Map([["job", " "]]), false)).toEqual([
      "backups",
      "restore",
    ]);
  });

  test("quotes what a shell would change", () => {
    const words = ["--profile=work", "a b", "it's", "$HOME", "~/x"];
    expect(shellLine(words, false)).toBe(String.raw`--profile=work 'a b' 'it'\''s' '$HOME' '~/x'`);
    expect(shellLine(words, true)).toBe("--profile=work 'a b' 'it''s' '$HOME' '~/x'");
  });

  test("quotes what PowerShell would split, expand or end early", () => {
    const line = (...words: ReadonlyArray<string>) => shellLine(words, true);
    expect(line("winget", "install", "--no-refresh", "--", "Git.Git", "https://a.b/c")).toBe(
      "winget install --no-refresh -- Git.Git https://a.b/c",
    );
    expect(line("-one.two", "--url=a:b", "@name", "a,b")).toBe(
      "'-one.two' '--url=a:b' '@name' 'a,b'",
    );
    expect(line("Ana\u2019s", "\u2018a\u201B")).toBe(
      "'Ana\u2019\u2019s' '\u2018\u2018a\u201B\u201B'",
    );
    // Only a word with a space gets quotes from Windows PowerShell 5.1, which the \\ would escape.
    expect(line("C:\\a b\\", "C:\\a\\")).toBe("'C:\\a b' 'C:\\a\\'");
  });

  test("a required value comes first, then arguments without gaps", () => {
    const message = (values: ReadonlyArray<readonly [string, string]>) =>
      missingValue(restore, new Map(values))?.message;
    expect(message([["note", "n"]])).toBe("job is required.");
    expect(
      message([
        ["job", "docs"],
        ["note", "n"],
      ]),
    ).toBe("Set destination before note.");
    expect(message([["job", "docs"]])).toBeUndefined();
  });

  test("splits several values as a shell does", () => {
    expect(typedWords(String.raw`one 'two  three' four\ five "it's" ~/x a~`, false)).toEqual([
      "one",
      "two  three",
      "four five",
      "it's",
      `${homedir()}/x`,
      "a~",
    ]);
    expect(typedWords(String.raw`C:\fonts\a.ttf "C:\My Fonts\b.ttf"`, true)).toEqual([
      String.raw`C:\fonts\a.ttf`,
      String.raw`C:\My Fonts\b.ttf`,
    ]);
    expect(typedWords("   ", false)).toEqual([]);
  });
});
