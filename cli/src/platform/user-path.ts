import { runCommand } from "@/process";

/** The entries of the `Path` value `reg query HKCU\Environment /v Path` printed, expanded. */
export function parseUserPath(output: string, env: NodeJS.ProcessEnv): string[] {
  const value = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(output)?.[1] ?? "";
  return value
    .split(";")
    .map((entry) => entry.replaceAll(/%([^%]+)%/g, (whole, name: string) => env[name] ?? whole))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

const normalized = (entry: string) => entry.toLowerCase().replace(/\\+$/, "");

/**
 * A Windows OpenSSH session starts with only the machine `PATH`, so the user's own tools, such
 * as WinGet, Scoop and PowerShell 7 from the Store, are missing. Append the user's registered
 * `PATH`, as an interactive session has it.
 */
export async function addUserPathOverSsh(): Promise<void> {
  // Tests run the Windows entry point on Linux and macOS, sometimes over SSH, where there is no reg.
  if (process.platform !== "win32" || process.env.SSH_CONNECTION === undefined) {
    return;
  }
  const result = await runCommand("reg", ["query", String.raw`HKCU\Environment`, "/v", "Path"], {
    inherit: false,
  });
  // reg exits 1 when the user has no PATH of their own.
  if (result.code !== 0) {
    return;
  }
  const current = (process.env.PATH ?? "").split(";").filter((entry) => entry !== "");
  const known = new Set(current.map(normalized));
  const missing = parseUserPath(result.stdout, process.env).filter(
    (entry) => !known.has(normalized(entry)),
  );
  if (missing.length > 0) {
    process.env.PATH = [...current, ...missing].join(";");
  }
}
