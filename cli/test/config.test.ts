import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  autoMachineId,
  configFilePath,
  defaultStateRoot,
  ensureStateRoot,
  hostSystemTriple,
  loadConfig,
  stateRoot,
  suggestMachineIds,
} from "@/config";
import { hostMachineId, tailscaleMachineName } from "@/config/machine-id";
import { machineStateDir } from "@/config/paths";

const temps: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "outfitting-config-"));
  temps.push(dir);
  return dir;
}

test("Windows defaults to Local AppData; Unix and explicit state roots are unchanged", async () => {
  const home = await tempRoot();
  const localAppData = join(home, "different", "local");
  expect(defaultStateRoot(home, "win32", localAppData)).toBe(join(localAppData, "outfitting"));
  expect(defaultStateRoot(home, "win32", "")).toBe(join(home, "AppData", "Local", "outfitting"));
  expect(defaultStateRoot(home, "linux")).toBe(join(home, ".config", "outfitting"));
  vi.stubEnv("OUTFITTING_STATE_ROOT", join(home, "custom"));
  expect(stateRoot(home)).toBe(join(home, "custom"));
});

test("machine state lives under the Windows state root, ~/.local/state elsewhere, XDG_STATE_HOME first", async () => {
  const home = await tempRoot();
  const localAppData = join(home, "different", "local");
  vi.stubEnv("XDG_STATE_HOME", "");
  vi.stubEnv("LOCALAPPDATA", localAppData);
  expect(machineStateDir(home, "win32")).toBe(join(localAppData, "outfitting", "state"));
  expect(machineStateDir(home, "darwin")).toBe(join(home, ".local", "state", "outfitting"));
  vi.stubEnv("OUTFITTING_STATE_ROOT", join(home, "custom"));
  expect(machineStateDir(home, "win32")).toBe(join(home, "custom", "state"));
  expect(machineStateDir(home, "linux")).toBe(join(home, ".local", "state", "outfitting"));
  vi.stubEnv("XDG_STATE_HOME", join(home, "xdg"));
  expect(machineStateDir(home, "win32")).toBe(join(home, "xdg", "outfitting"));
  expect(machineStateDir(home, "linux")).toBe(join(home, "xdg", "outfitting"));
});

describe("machine id", () => {
  test("builds nix-style triples", () => {
    expect(hostSystemTriple("darwin", "arm64")).toBe("aarch64-darwin");
    expect(() => hostSystemTriple("darwin", "unsupported")).toThrow("Apple Silicon");
    expect(hostSystemTriple("linux", "x64")).toBe("x86_64-linux");
    expect(hostSystemTriple("win32", "x64")).toBe("x86_64-windows");
  });

  test("auto machine id is user:triple", () => {
    expect(autoMachineId("darwin", "arm64", "jfalava")).toBe("jfalava:aarch64-darwin");
  });

  test("suggests the Tailscale machine name, not the -rex peer or the tailnet suffix", () => {
    const status = JSON.stringify({
      Self: { DNSName: "JFA-Mac-Mini.tail1234.ts.net." },
      Peer: { a: { DNSName: "jfa-mac-mini-rex.tail1234.ts.net." } },
    });
    expect(tailscaleMachineName(status)).toBe("jfa-mac-mini");
    expect(tailscaleMachineName(JSON.stringify({ Self: { DNSName: "" } }))).toBeUndefined();
    expect(tailscaleMachineName("not json")).toBeUndefined();
  });

  test("the host alternative is username-hostname-arch with unsafe characters replaced", () => {
    expect(hostMachineId("Mac mini (2)\n", "jfalava", "arm64")).toBe("jfalava-mac-mini-2-aarch64");
    expect(hostMachineId("  ", "jfalava", "arm64")).toBeUndefined();
  });

  test("suggestions put Tailscale first and survive a missing tailscale binary", async () => {
    vi.stubEnv("USER", "jfalava");
    const run = vi.fn(async (command: string) => {
      if (command === "tailscale") {
        return {
          code: 0,
          stdout: JSON.stringify({ Self: { DNSName: "oci-box.ts.net." } }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "Mac-mini\n", stderr: "" };
    });
    const arch = process.arch === "x64" ? "x86_64" : "aarch64";
    expect(await suggestMachineIds(run, "darwin")).toEqual(["oci-box", `jfalava-mac-mini-${arch}`]);

    const missing = vi.fn(async (command: string) => {
      if (command === "tailscale") {
        throw new Error("spawn tailscale ENOENT");
      }
      return { code: 0, stdout: "Mac-mini\n", stderr: "" };
    });
    expect(await suggestMachineIds(missing, "darwin")).toEqual([`jfalava-mac-mini-${arch}`]);
    expect(await suggestMachineIds(missing, "win32")).toEqual([]);
  });
});

describe("loadConfig", () => {
  test("defaults without config file and has no implicit source", async () => {
    const root = await tempRoot();
    const config = await loadConfig({ stateRoot: root });
    expect(config.stateRoot).toBe(root);
    expect(config.configPath).toBe(configFilePath(root));
    expect(config.machineIdOverridden).toBe(false);
    expect(config.machineId).toMatch(/^.+:.+$/);
    expect(config.source).toBeUndefined();
    expect(config.declarations).toBeUndefined();
  });

  test("requires an explicitly selected config file to exist", async () => {
    const root = await tempRoot();
    const missingConfig = join(root, "missing.toml");
    await expect(loadConfig({ stateRoot: root, configPath: missingConfig })).rejects.toThrow(
      `Config file not found: ${missingConfig}.`,
    );

    vi.stubEnv("OUTFITTING_CONFIG", missingConfig);
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow(
      `Config file not found: ${missingConfig}.`,
    );
  });

  test("rejects config schema 1", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "config.toml"), 'schema = 1\n[fonts]\nbucket = "fonts"\n');
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow("must set `schema = 2`");
  });

  test("loads the optional font bucket without a source", async () => {
    const root = await tempRoot();
    await writeFile(
      join(root, "config.toml"),
      `schema = 2\n[fonts]\nbucket = " team-font-library "\n`,
    );
    const config = await loadConfig({ stateRoot: root });
    expect(config.fonts).toEqual({ bucket: "team-font-library" });
    expect(config.source).toBeUndefined();
  });

  test.each([
    'bucket = "   "',
    "bucket = 12",
    'bucket = "library"\nendpoint = "https://example.com"',
  ])("rejects invalid font configuration: %s", async (fonts) => {
    const root = await tempRoot();
    await writeFile(join(root, "config.toml"), `schema = 2\n[fonts]\n${fonts}\n`);
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow();
  });

  test("reads one TOML document, resolves local source relative to it, and honors overrides", async () => {
    const root = await tempRoot();
    const configPath = join(root, "machine", "config.toml");
    await ensureStateRoot(join(root, "state"));
    await mkdir(join(root, "machine"));
    await writeFile(
      configPath,
      [
        "schema = 2",
        'machine_id = "from-file:aarch64-linux"',
        "",
        "[source]",
        'path = "../checkout"',
        "",
        "[linux]",
        'profile = "work"',
        "",
        "[profiles.work.linux.apt]",
        'manifest = "packages/apt.txt"',
      ].join("\n"),
      "utf8",
    );

    const fromFile = await loadConfig({ stateRoot: join(root, "state"), configPath });
    expect(fromFile.configPath).toBe(configPath);
    expect(fromFile.source).toEqual({ kind: "local", path: join(root, "checkout") });
    expect(fromFile.machineId).toBe("from-file:aarch64-linux");
    expect(fromFile.machineIdOverridden).toBe(true);
    expect(fromFile.linux).toEqual({ profile: "work" });
    expect(fromFile.declarations?.profiles.work?.linux?.apt).toEqual({
      manifest: "packages/apt.txt",
    });

    vi.stubEnv("OUTFITTING_MACHINE_ID", "from-env:x86_64-linux");
    const fromEnv = await loadConfig({ stateRoot: join(root, "state"), configPath });
    expect(fromEnv.machineId).toBe("from-env:x86_64-linux");
  });

  test("rejects malformed TOML", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "config.toml"), "schema = [not TOML");
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow(/not valid TOML/);
  });

  test("rejects unsupported keys and reserved source-root declarations", async () => {
    const root = await tempRoot();
    await writeFile(join(root, "config.toml"), "schema = 2\nextra = true\n");
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow(
      'Expected no excess property\n  at ["extra"]',
    );

    await writeFile(
      join(root, "config.toml"),
      [
        "schema = 2",
        "[source]",
        'path = "."',
        "[profiles.work.linux.apt]",
        'manifest = "config.toml"',
      ].join("\n"),
    );
    await expect(loadConfig({ stateRoot: root })).rejects.toThrow(/reserved root file/);
  });
});
