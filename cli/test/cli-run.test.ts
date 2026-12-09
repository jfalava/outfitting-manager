import { spawnSync } from "node:child_process";
import { Writable } from "node:stream";

import { withActivity, withProgress } from "@jfalava/ui-effect-cli/progress";
import { ProgramStatus, withInput } from "@jfalava/ui-effect-cli/status";
import type { StatusOutput, StatusSession } from "@jfalava/ui-effect-cli/status";
import { ConfigProvider, Effect, Exit, Terminal } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { runCli } from "@/cli/run";
import { tryPromise } from "@/effect";
import { CliFailure } from "@/errors";
import type { runCommand } from "@/process";
import { activateNixSystem } from "@/update/nix/activate";

const originalExitCode = process.exitCode;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

function output() {
  const chunks: string[] = [];
  const all = () => chunks.join("");
  const status: StatusOutput = { isTTY: true, write: (chunk) => void chunks.push(chunk) };
  return {
    chunks,
    status,
    all,
    /** Window titles in order; the final report hands the title back with an empty one. */
    titles: () => [...all().matchAll(/\u001b\]2;([^\u001b]*)\u001b\\/g)].map((match) => match[1]),
    /** OSC 7501 reports in order. */
    records: () =>
      [...all().matchAll(/\u001b\]7501;([^\u001b]*)\u001b\\/g)].map((match) => match[1]!),
  };
}

/** A non-TTY progress stream whose output the test ignores. */
function quietStream() {
  const stream = new Writable({ write: (_chunk, _encoding, callback) => callback() });
  return Object.assign(stream, { isTTY: false }) as unknown as NodeJS.WriteStream;
}

/** Subprocesses report regardless of the host's TERM and opt-out. */
const reportingEnv = { ...process.env, TERM: "xterm-256color", OUTFITTING_PROGRAM_STATUS: "1" };

/** A decoded free-text key of one OSC 7501 report. */
function field(record: string | undefined, key: "title" | "msg") {
  const value = record?.split(":").find((pair) => pair.startsWith(`${key}=`));
  return value === undefined
    ? undefined
    : Buffer.from(value.slice(key.length + 1), "base64").toString();
}

/** Run with an empty environment, so the host's TERM and opt-out do not decide reporting. */
const run = <Name extends string, Input, ContextInput, E, R>(
  root: Command.Command<Name, Input, ContextInput, E, R>,
  args: ReadonlyArray<string>,
  status?: StatusOutput,
  env: Record<string, string> = {},
) =>
  runCli(root, "1.0.0", args, status).pipe(
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  );

test("canonical command titles precede the handler and preserve grouped aliases and shared flags", async () => {
  const captured = output();
  const family = Command.make("nix").pipe(
    Command.withSharedFlags({ profile: Flag.String("profile") }),
  );
  const values: string[] = [];
  const child = Command.make("switch", { token: Argument.String("token") }, ({ token }) =>
    Effect.gen(function* () {
      const parent = yield* family;
      values.push(`${parent.profile}:${token}`);
      expect(captured.titles()).toContain("Outfitting Manager: Working");
    }),
  ).pipe(Command.withAlias("s"));
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      { group: "Maintenance", commands: [family.pipe(Command.withSubcommands([child]))] },
    ]),
  );

  await Effect.runPromise(
    run(root, ["nix", "s", "secret-token", "--profile", "private-profile"], captured.status),
  );

  expect(values).toEqual(["private-profile:secret-token"]);
  expect(captured.chunks.join("")).not.toContain("secret-token");
  expect(captured.chunks.join("")).not.toContain("private-profile");
  expect(captured.records().at(-1)).toContain("state=done");
  expect(process.exitCode).toBeUndefined();
});

test.each(
  [
    [],
    ["--help"],
    ["--version"],
    ["nix"],
    ["nix", "switch", "--help"],
    ["nix", "switch"],
    ["nix", "switch", "target", "--bad-flag"],
  ].map((args) => ({ args })),
)("help/version/parse errors ($args) never start terminal reporting", async ({ args }) => {
  const captured = output();
  const handler = vi.fn(() => Effect.void);
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      Command.make("nix").pipe(
        Command.withSubcommands([
          Command.make("switch", { target: Argument.String("target") }, handler),
        ]),
      ),
    ]),
  );

  await Effect.runPromise(run(root, args, captured.status));

  expect(captured.chunks).toEqual([]);
  expect(handler).not.toHaveBeenCalled();
});

test.each<Record<string, string>>([{ TERM: "dumb" }, { OUTFITTING_PROGRAM_STATUS: "0" }])(
  "with reporting off (%o), a failed command rings the error bell and a usage error does not",
  async (env) => {
    const root = Command.make("outfitting-manager").pipe(
      Command.withSubcommands([
        Command.make("nix").pipe(
          Command.withSubcommands([
            Command.make("switch", { target: Argument.String("target") }, ({ target }) =>
              Effect.fail(
                target === "user-error"
                  ? new CliError.UserError({ cause: "failed" })
                  : new CliFailure({ message: "failed" }),
              ),
            ),
          ]),
        ),
      ]),
    );
    /** What reaches the terminal: with reporting off, bells and nothing else. */
    const written = async (args: ReadonlyArray<string>) => {
      const captured = output();
      await Effect.runPromiseExit(run(root, args, captured.status, env));
      return captured.chunks;
    };

    // A usage error returns at once with its message; there is no run to call anyone back to.
    expect(await written(["nix", "switch"])).toEqual([]);
    expect(await written(["nix", "switch", "target", "--bad-flag"])).toEqual([]);
    expect(process.exitCode).toBe(1);
    expect(await written(["nix", "switch", "cli-failure"])).toEqual(["\u0007\u0007"]);
    expect(await written(["nix", "switch", "user-error"])).toEqual(["\u0007\u0007"]);
  },
);

test.each(["failure", "defect"])("%s retains the error and preserves exit code", async (kind) => {
  const captured = output();
  const failed =
    kind === "failure"
      ? Effect.fail(new CliFailure({ message: "token=SECRET" }))
      : Effect.die(new Error("token=SECRET"));
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([Command.make("update", {}, () => failed)]),
  );

  await Effect.runPromise(run(root, ["update"], captured.status));

  expect(process.exitCode).toBe(1);
  expect(captured.records().at(-1)).toContain("state=error");
  expect(captured.titles()).toContain("Outfitting Manager: Failed");
  expect(captured.titles().at(-1)).toBe("");
  expect(captured.chunks.join("")).not.toContain("SECRET");
  expect(captured.chunks.join("")).not.toContain("state=clear");
  expect(captured.chunks.join("")).not.toContain("\u0007");
});

test("interruption reports idle and seals captured callbacks", async () => {
  const captured = output();
  let callbacks: StatusSession | undefined;
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      Command.make("update", {}, () =>
        Effect.gen(function* () {
          callbacks = yield* ProgramStatus;
          callbacks.phase("Downloading");
          callbacks.alert("password-required");
          return yield* Effect.interrupt;
        }),
      ),
    ]),
  );

  const exit = await Effect.runPromiseExit(run(root, ["update"], captured.status));
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(captured.records().at(-1)).toContain("state=idle");
  expect(captured.chunks.join("")).not.toContain("state=error");
  const beforeLateCallback = [...captured.chunks];
  callbacks!.resume();
  callbacks!.phase("Late work");
  callbacks!.alert("error");
  expect(captured.chunks).toEqual(beforeLateCallback);
});

test("shared activity progress updates the title without inventing a percentage", async () => {
  const captured = output();
  const progressOutput = quietStream();
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      Command.make("apply", {}, () =>
        withActivity("Installing packages", Effect.void, { stream: progressOutput }),
      ),
    ]),
  );

  await Effect.runPromise(run(root, ["apply"], captured.status));

  // The activity hands the previous phase back when it ends.
  expect(captured.titles()).toEqual([
    "Outfitting Manager: Working",
    "Outfitting Manager: Installing packages",
    "Outfitting Manager: Working",
    "",
  ]);
  expect(captured.chunks.join("")).not.toContain("progress=");
});

test("reporting does not read, subscribe to input data, or change stdin", async () => {
  const captured = output();
  const read = vi.spyOn(process.stdin, "read");
  const on = vi.spyOn(process.stdin, "on");
  const setEncoding = vi.spyOn(process.stdin, "setEncoding");
  const resume = vi.spyOn(process.stdin, "resume");
  const pause = vi.spyOn(process.stdin, "pause");
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([Command.make("status", {}, () => Effect.void)]),
  );

  await Effect.runPromise(run(root, ["status"], captured.status));

  expect(read).not.toHaveBeenCalled();
  expect(on.mock.calls.filter(([event]) => event === "data" || event === "readable")).toEqual([]);
  expect(setEncoding).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect(captured.chunks.join("")).not.toContain("7501;?");
});

test.each(["SIGINT", "SIGTERM"])("runMain installs %s handling before titles start", (signal) => {
  const result = spawnSync(
    "bun",
    [
      "-e",
      `
      import { BunRuntime } from "@effect/platform-bun";
      import { Effect } from "effect";
      import { Command } from "effect/cli";
      import { runCli } from "./src/cli/run";
      const root = Command.make("outfitting-manager").pipe(Command.withSubcommands([
        Command.make("demo", {}, () => Effect.sleep("30 seconds")),
      ]));
      let interrupted = false;
      BunRuntime.runMain(runCli(root, "1.0.0", ["demo"], {
        isTTY: true,
        write: (text) => {
          process.stdout.write(text);
          if (!interrupted) {
            interrupted = true;
            if (process.listenerCount("${signal}") === 0) process.exit(2);
            process.kill(process.pid, "${signal}");
          }
        },
      }), { disableErrorReporting: true });
      `,
    ],
    { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000, env: reportingEnv },
  );

  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(130);
  expect(result.stdout).toContain("state=idle");
  expect(result.stdout).not.toContain("state=error");
  expect(result.stdout).toContain(Buffer.from("Outfitting Manager: Cancelled").toString("base64"));
  expect(result.stdout.endsWith("\u001b]2;\u001b\\")).toBe(true);
  expect(result.stdout).not.toContain("state=done");
});

test.each([0, 7])(
  "sudo authentication integrates with scoped status and exit handling (exit %s)",
  async (code) => {
    const captured = output();
    const observed: string[] = [];
    const runSudo = vi.fn<typeof runCommand>().mockImplementation(async (_command, args) => {
      const stage =
        args[0] === "-n" ? "check" : args.includes("nix-env") ? "set-profile" : "activate";
      const current = captured.records().at(-1)!;
      observed.push(`${stage}:${current.match(/state=([a-z]+)/)![1]}`);
      return {
        code: stage === "check" ? 1 : stage === "set-profile" ? code : 0,
        stdout: "",
        stderr: "",
      };
    });
    const root = Command.make("outfitting-manager").pipe(
      Command.withSubcommands([
        Command.make("switch", {}, () =>
          Effect.flatMap(ProgramStatus, (session) => {
            session.phase("Activating");
            return tryPromise(() =>
              activateNixSystem({
                systemConfig: "/nix/store/system",
                run: runSudo,
                alert: session.alert,
                resume: session.resume,
              }),
            );
          }),
        ),
      ]),
    );

    await Effect.runPromise(run(root, ["switch"], captured.status));

    expect(observed).toEqual(
      code === 0
        ? ["check:working", "set-profile:blocked", "activate:working"]
        : ["check:working", "set-profile:blocked"],
    );
    expect(process.exitCode).toBe(code === 0 ? undefined : 1);
    expect(captured.records().at(-1)).toContain(code === 0 ? "state=done" : "state=error");
  },
);

test.each(["handler-cli-error", "cleanup-defect", "exit-code", "interrupt-with-defect"])(
  "%s cannot be published as successful completion or pure cancellation",
  async (scenario) => {
    const captured = output();
    const cleanup = Effect.addFinalizer(() => Effect.die(new Error("cleanup failed")));
    const effects = {
      "handler-cli-error": Effect.fail(new CliError.UserError({ cause: "failed" })),
      "cleanup-defect": cleanup,
      "exit-code": Effect.sync(() => {
        process.exitCode = 7;
      }),
      "interrupt-with-defect": cleanup.pipe(Effect.andThen(Effect.interrupt)),
    };
    const root = Command.make("outfitting-manager").pipe(
      Command.withSubcommands([
        Command.make("apply", {}, () => effects[scenario as keyof typeof effects]),
      ]),
    );
    await Effect.runPromiseExit(run(root, ["apply"], captured.status));
    expect(captured.records().at(-1)).toContain("state=error");
    expect(captured.chunks.join("")).not.toContain("state=done");
    expect(captured.chunks.join("")).not.toContain("state=idle");
  },
);

test("a prompt quit reports cancellation even when cleanup then fails", async () => {
  const captured = output();
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      Command.make("apply", {}, () =>
        withInput(Effect.fail(new Terminal.QuitError())).pipe(
          Effect.orDie,
          Effect.ensuring(Effect.die(new Error("cleanup failed"))),
        ),
      ),
    ]),
  );
  await Effect.runPromiseExit(run(root, ["apply"], captured.status));
  expect(process.exitCode).toBe(1);
  expect(captured.records().at(-1)).toContain("state=idle");
  expect(captured.all()).not.toContain("state=done");
});

test.each(["explicit", "implicit"])(
  "%s credential Ctrl-C reports cancellation and stores nothing",
  (mode) => {
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
    import { BunRuntime } from "@effect/platform-bun";
    import { Command } from "effect/cli";
    import { runCli } from "./src/cli/run";
    import { configureToken } from "./src/sync/configure";
    import { apiToken } from "./src/sync/keychain";
    delete process.env.AMP_ORB;
    delete process.env.OUTFITTING_SYNC_TOKEN;
    Object.defineProperty(process.stdin, "isTTY", { value: true });
    process.stdin.setRawMode = () => {};
    Bun.secrets = {
      get: async () => null,
      set: async () => { throw new Error("Must not save credentials"); },
    };
    const handler = ${mode === "explicit" ? "configureToken" : "apiToken"};
    const root = Command.make("outfitting-manager").pipe(Command.withSubcommands([
      Command.make("demo", {}, () => handler),
    ]));
    const on = process.stdin.on.bind(process.stdin);
    process.stdin.on = (event, listener) => {
      const result = on(event, listener);
      if (event === "data") queueMicrotask(() => process.stdin.emit("data", "\\u0003"));
      return result;
    };
    BunRuntime.runMain(runCli(root, "1.0.0", ["demo"], {
      isTTY: true, write: (text) => process.stdout.write(text),
    }), { disableErrorReporting: true });
  `,
      ],
      { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000, env: reportingEnv },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(130);
    expect(result.stdout).toContain("state=blocked");
    expect(result.stdout).toContain("kind=auth");
    expect(result.stdout).toContain("state=idle");
    expect(result.stdout).not.toContain("state=error");
    expect(result.stdout).not.toContain("state=done");
  },
);

test.skipIf(process.platform === "win32").each(["cancel", "answer"])(
  "plaintext credential prompt handles %s in a real PTY",
  (action) => {
    const source = `
      import { BunRuntime } from "@effect/platform-bun";
      import { Command } from "effect/cli";
      import { runCli } from "./src/cli/run";
      import { configureWorker } from "./src/sync/configure";
      Bun.secrets = { set: async ({ value }) => console.log("stored:" + value) };
      const root = Command.make("outfitting-manager").pipe(Command.withSubcommands([
        Command.make("demo", {}, () => configureWorker()),
      ]));
      BunRuntime.runMain(runCli(root, "1.0.0", ["demo"]), { disableErrorReporting: true });
    `;
    const result = spawnSync(
      "bun",
      [
        "-e",
        `
        let output = "";
        let sent = false;
        const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(source)}], {
          env: { ...process.env, TERM: "xterm-256color", OUTFITTING_PROGRAM_STATUS: "1" },
          terminal: { data(terminal, data) {
            output += Buffer.from(data).toString();
            if (!sent && output.includes("keychain)")) {
              sent = true;
              setTimeout(() => terminal.write(${JSON.stringify(action === "cancel" ? "\u0003" : "https://sync.example.test\r")}), 20);
            }
          } },
        });
        const code = await child.exited;
        await Bun.sleep(20);
        child.terminal.close();
        process.stdout.write(output);
        process.exitCode = code;
        `,
      ],
      { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 5000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(action === "cancel" ? 130 : 0);
    expect(result.stdout).toContain("state=blocked");
    expect(result.stdout).toContain("kind=question");
    expect(result.stdout).toContain(action === "cancel" ? "state=idle" : "state=done");
    expect(result.stdout).not.toContain("state=error");
    if (action === "cancel") {
      expect(result.stdout).not.toContain("stored:");
      expect(result.stdout).not.toContain("state=done");
    } else {
      expect(result.stdout).toContain("stored:https://sync.example.test");
    }
  },
);

test("tracked operations are named in status, count attempts, and the next activity drops the percentage", async () => {
  const captured = output();
  const progressOutput = quietStream();
  const observed: string[] = [];
  const observe = () => observed.push(captured.records().at(-1)!);
  const root = Command.make("outfitting-manager").pipe(
    Command.withSubcommands([
      Command.make("apply", {}, () =>
        Effect.gen(function* () {
          yield* withProgress(
            "Apply",
            3,
            (progress) =>
              Effect.gen(function* () {
                yield* progress.track("First", Effect.sync(observe));
                yield* progress.track("Second", Effect.fail("failed")).pipe(Effect.ignore);
                yield* progress.track("Third", Effect.sync(observe));
              }),
            { stream: progressOutput },
          );
          yield* withActivity("Publishing", Effect.sync(observe), { stream: progressOutput });
        }),
      ),
    ]),
  );
  await Effect.runPromise(run(root, ["apply"], captured.status));
  expect(observed[0]).toContain("progress=0");
  expect(field(observed[0], "title")).toBe("Outfitting Manager: First 0%");
  expect(field(observed[0], "msg")).toBe("apply: Apply · First");
  expect(observed[1]).toContain("progress=66");
  expect(field(observed[1], "title")).toBe("Outfitting Manager: Third 66%");
  expect(observed[2]).not.toContain("progress=");
  expect(field(observed[2], "title")).toBe("Outfitting Manager: Publishing");
  expect(field(observed[2], "msg")).toBe("apply: Publishing");
  expect(captured.chunks.some((chunk) => chunk.includes("progress=100"))).toBe(true);
  expect(captured.records().at(-1)).toContain("state=done");
});
