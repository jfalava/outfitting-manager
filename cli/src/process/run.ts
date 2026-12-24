import { spawn } from "node:child_process";
import type { StdioOptions } from "node:child_process";

import type { Progress } from "@jfalava/ui-effect-cli/progress";

import { ui } from "@/ui";

export interface RunCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Inherit stdio (default true). */
  inherit?: boolean;
  /** With inherit false, receive stderr line by line instead of capturing it. */
  onStderrLine?: (line: string) => void;
  /** With inherit false, write this to stdin and close it; stdin is empty otherwise. */
  input?: string;
  /** Kills the command when it aborts, and rejects once the command is gone. */
  signal?: AbortSignal | undefined;
  /**
   * With inherit false, start the command without this terminal. Captured stdio does not keep a
   * command from opening the terminal itself (CONIN$, /dev/tty) to ask something: the question
   * goes to the captured output, and the command takes this process's keys while it waits.
   */
  detached?: boolean;
}

export interface RunCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ChildProcessEvents {
  on(event: "error", listener: (error: Error) => void): void;
  on(event: "exit", listener: () => void): void;
  on(event: "close", listener: (code: number | null) => void): void;
}

function stdioFor(inherit: boolean, input: string | undefined): StdioOptions {
  if (inherit) {
    return "inherit";
  }
  return [input === undefined ? "ignore" : "pipe", "pipe", "pipe"];
}

/**
 * Run a subprocess. When inherit is true, streams live to the terminal and
 * still captures nothing; callers that need output should set inherit false.
 */
export function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  const inherit = options.inherit !== false;
  return new Promise((resolve, reject) => {
    // SAFETY: a ChildProcess emits these events with these arguments; the overloads
    // only name the events this function listens to.
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: stdioFor(inherit, options.input),
      signal: options.signal,
      detached: options.detached,
      // A command can ignore SIGTERM, and an abort waits for its exit.
      killSignal: "SIGKILL",
    }) as ReturnType<typeof spawn> & ChildProcessEvents;
    // stdin is a pipe only when there is input to write.
    child.stdin?.end(options.input);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const onStderrLine = options.onStderrLine;
    if (!inherit) {
      child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      if (onStderrLine === undefined) {
        child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
      } else {
        let pending = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            onStderrLine(line.replace(/\r$/, ""));
          }
        });
        // "close" follows the end of every stdio stream, so the last line arrives first.
        child.stderr?.on("end", () => {
          if (pending.length > 0) {
            onStderrLine(pending);
          }
        });
      }
    }

    const abandon = (error: Error) => {
      // What the command started can hold these open after it, which would keep this process alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        reject(error);
        return;
      }
      // Windows deletes no file that a running process has open, so the caller can clean up only now.
      child.on("exit", () => reject(error));
    };
    child.on("error", abandon);
    // An abort emits `error` only while the command itself runs, not while its output is still held.
    options.signal?.addEventListener(
      "abort",
      () => abandon(new Error(`${command} was stopped.`, { cause: options.signal?.reason })),
      { once: true },
    );
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

export async function which(command: string): Promise<string | undefined> {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    const result = await runCommand(probe, [command], { inherit: false });
    if (result.code !== 0) {
      return undefined;
    }
    const line = result.stdout.trim().split(/\r?\n/)[0]?.trim();
    return line || undefined;
  } catch {
    return undefined;
  }
}

/** Replay captured package-manager output above the live progress region. */
export function logCommandOutput(progress: Progress, result: RunCommandResult): void {
  // Carriage-return download updates overwrite a row; only replay its last state.
  const stdout = result.stdout.replaceAll("\r\n", "\n").replaceAll(/[^\n]*\r(?=[^\n])/g, "");
  const stderr = result.stderr.replaceAll("\r\n", "\n").replaceAll(/[^\n]*\r(?=[^\n])/g, "");
  if (stdout.trim()) {
    progress.log(ui.info(stdout));
  }
  if (stderr.trim()) {
    progress.log(result.code === 0 ? ui.note(stderr) : ui.error(stderr));
  }
}
