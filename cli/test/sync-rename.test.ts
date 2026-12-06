import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";

import { renameMachine } from "@/sync/rename";

const temps: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

/** A Worker over Maps: current lockfiles per machine and kind, and status machines. */
function fakeWorker(
  lockfiles: Record<string, Record<string, string>>,
  statusMachines: string[] = [],
) {
  const deleted: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const parts = new URL(String(input)).pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    const method = init?.method ?? "GET";
    const json = (value: unknown) =>
      new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
    if (parts[0] === "status") {
      return json({ machines: statusMachines.map((machine) => ({ machine, sections: {} })) });
    }
    if (parts[0] === "machines" && method === "DELETE" && parts[1] !== undefined) {
      deleted.push(parts[1]);
      delete lockfiles[parts[1]];
      return new Response(null, { status: 204 });
    }
    const [, machine = "", kind] = parts;
    if (kind === undefined) {
      return json(Object.keys(lockfiles[machine] ?? {}).toSorted());
    }
    if (method === "PUT") {
      const body = init?.body;
      const text = new TextDecoder().decode(body instanceof Uint8Array ? body : new Uint8Array());
      lockfiles[machine] = { ...lockfiles[machine], [kind]: text };
      return json({ hash: "a".repeat(64), size: text.length });
    }
    const content = lockfiles[machine]?.[kind];
    return content === undefined ? json({ error: "Lockfile not found" }) : new Response(content);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { deleted };
}

async function machineSetup(machineId: string) {
  const root = await mkdtemp(join(tmpdir(), "outfitting-rename-"));
  temps.push(root);
  await mkdir(join(root, "checkout"));
  const configPath = join(root, "state", "config.toml");
  await mkdir(join(root, "state"));
  const config = (id: string) =>
    [
      "schema = 2",
      `machine_id = "${id}"`,
      "",
      "[source]",
      'path = "../checkout"',
      "",
      "[profiles.work.linux.apt]",
      'manifest = "packages/apt.txt"',
      "",
    ].join("\n");
  await writeFile(configPath, config(machineId));
  vi.stubEnv("OUTFITTING_SYNC_URL", "https://worker.example");
  vi.stubEnv("OUTFITTING_SYNC_TOKEN", "token");
  vi.stubEnv("OUTFITTING_MACHINE_ID", undefined);
  const options = {
    stateRoot: join(root, "state"),
    configPath,
    pendingPath: join(root, "rename"),
    recoveryDir: join(root, "recovery"),
    suggest: async () => ["jfa-mac-mini"],
  };
  return { root, configPath, config, options };
}

describe("sync rename", () => {
  test("copies the current lockfiles, sets machine_id, then deletes the old ID", async () => {
    const { configPath, options } = await machineSetup("jfalava:aarch64-darwin");
    const lockfiles = { "jfalava:aarch64-darwin": { nix: "mac lock\n", bun: "bun lock\n" } };
    const { deleted } = fakeWorker(lockfiles);

    await Effect.runPromise(renameMachine(options));

    expect(lockfiles).toEqual({ "jfa-mac-mini": { bun: "bun lock\n", nix: "mac lock\n" } });
    expect(deleted).toEqual(["jfalava:aarch64-darwin"]);
    expect(await readFile(configPath, "utf8")).toContain('machine_id = "jfa-mac-mini"');
    await expect(lstat(options.pendingPath)).rejects.toThrow("ENOENT");
  });

  test.each([
    ["an ID the Worker already has lockfiles for", "oci-box", "already has data"],
    ["an ID the Worker already has status for", "status-only", "already has data"],
    ["the fleet ID", "outfitting", "fleet-wide"],
    ["an ID that is not a path segment", "a/b", "is not a machine ID"],
  ])("refuses %s and changes nothing", async (_, target, message) => {
    const { configPath, config, options } = await machineSetup("old-id");
    const lockfiles = { "old-id": { nix: "lock\n" }, "oci-box": { nix: "box\n" } };
    const { deleted } = fakeWorker(lockfiles, ["status-only"]);

    await expect(Effect.runPromise(renameMachine({ ...options, target }))).rejects.toThrow(message);

    expect(lockfiles).toEqual({ "old-id": { nix: "lock\n" }, "oci-box": { nix: "box\n" } });
    expect(deleted).toEqual([]);
    expect(await readFile(configPath, "utf8")).toBe(config("old-id"));
    await expect(lstat(options.pendingPath)).rejects.toThrow("ENOENT");
  });

  test("refuses while a Nix recovery checkpoint is pending", async () => {
    const { options } = await machineSetup("old-id");
    fakeWorker({ "old-id": { nix: "lock\n" } });
    await mkdir(options.recoveryDir);
    await writeFile(join(options.recoveryDir, "phase"), "built\n");

    await expect(Effect.runPromise(renameMachine(options))).rejects.toThrow("recover nix");
  });

  test("a Home Manager config stops before the delete, and a second run finishes", async () => {
    const { root, configPath, config, options } = await machineSetup("oci-box-old");
    // Home Manager links config.toml to a file it generates.
    const generated = join(root, "generated.toml");
    await writeFile(generated, config("oci-box-old"));
    await rm(configPath);
    await symlink(generated, configPath);
    const lockfiles = { "oci-box-old": { nix: "lock\n" } };
    const { deleted } = fakeWorker(lockfiles);

    await Effect.runPromise(renameMachine({ ...options, target: "oci-box" }));
    expect(deleted).toEqual([]);
    expect(lockfiles).toEqual({ "oci-box-old": { nix: "lock\n" }, "oci-box": { nix: "lock\n" } });
    expect(await readFile(generated, "utf8")).toBe(config("oci-box-old"));

    // The person changes outfitting.json and applies it; a bare rename finishes the job.
    await writeFile(generated, config("oci-box"));
    await Effect.runPromise(renameMachine(options));
    expect(deleted).toEqual(["oci-box-old"]);
    expect(lockfiles).toEqual({ "oci-box": { nix: "lock\n" } });
    await expect(lstat(options.pendingPath)).rejects.toThrow("ENOENT");
  });
});
