import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";

import { pushLockfile } from "@/sync";
import { removeMachine } from "@/sync/remove";
import { renameMachine } from "@/sync/rename";

const temps: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(temps.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * A Worker over Maps: current lockfiles per machine and kind, and status machines. Like the real
 * one, it sends ETags, honors If-Match, and deletes a machine only while its lockfiles are the
 * ones the request names. `hook` runs before each request is handled.
 */
function fakeWorker(
  lockfiles: Record<string, Record<string, string>>,
  statusMachines: string[] = [],
  hook?: (method: string, path: string) => void | Promise<void>,
) {
  const deleted: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const parts = new URL(String(input)).pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    const method = init?.method ?? "GET";
    await hook?.(method, parts.join("/"));
    const body = () =>
      new TextDecoder().decode(init?.body instanceof Uint8Array ? init.body : new Uint8Array());
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    if (parts[0] === "status") {
      return json({ machines: statusMachines.map((machine) => ({ machine, sections: {} })) });
    }
    if (parts[0] === "machines" && method === "DELETE" && parts[1] !== undefined) {
      const { heads } = JSON.parse(body()) as { heads: Record<string, string> };
      const current = Object.fromEntries(
        Object.entries(lockfiles[parts[1]] ?? {}).map(([kind, text]) => [kind, hashOf(text)]),
      );
      if (
        JSON.stringify(current, Object.keys(current).toSorted()) !==
        JSON.stringify(heads, Object.keys(heads).toSorted())
      ) {
        return json({ error: "changed" }, 412);
      }
      deleted.push(parts[1]);
      delete lockfiles[parts[1]];
      return new Response(null, { status: 204 });
    }
    const [, machine = "", kind] = parts;
    if (kind === undefined) {
      return json(Object.keys(lockfiles[machine] ?? {}).toSorted());
    }
    const content = lockfiles[machine]?.[kind];
    if (method === "PUT") {
      const ifMatch = new Headers(init?.headers).get("If-Match");
      if (ifMatch !== null && (content === undefined || ifMatch !== `"${hashOf(content)}"`)) {
        return json({ error: "stale", current_hash: null }, 412);
      }
      const text = body();
      lockfiles[machine] = { ...lockfiles[machine], [kind]: text };
      return json({ hash: hashOf(text), size: text.length });
    }
    return content === undefined
      ? json({ error: "Lockfile not found" }, 404)
      : new Response(content, { headers: { ETag: `"${hashOf(content)}"` } });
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
  test("copies a push to the old ID between the two runs of a Home Manager rename", async () => {
    const { root, configPath, config, options } = await machineSetup("oci-box-old");
    const generated = join(root, "generated.toml");
    await writeFile(generated, config("oci-box-old"));
    await rm(configPath);
    await symlink(generated, configPath);
    const lockfiles: Record<string, Record<string, string>> = {
      "oci-box-old": { nix: "lock v1\n" },
    };
    fakeWorker(lockfiles);

    await Effect.runPromise(renameMachine({ ...options, target: "oci-box" }));
    // A timer's nix update still reads oci-box-old and publishes there.
    lockfiles["oci-box-old"] = { nix: "lock v2\n" };
    await writeFile(generated, config("oci-box"));
    await Effect.runPromise(renameMachine(options));

    expect(lockfiles).toEqual({ "oci-box": { nix: "lock v2\n" } });
  });

  test("keeps the old ID when it changes during the rename, and the next run finishes", async () => {
    const { options } = await machineSetup("old-id");
    const lockfiles: Record<string, Record<string, string>> = { "old-id": { nix: "v1\n" } };
    const { deleted } = fakeWorker(lockfiles, [], (method) => {
      if (method === "DELETE" && lockfiles["old-id"]?.nix === "v1\n" && deleted.length === 0) {
        // A command that read the old ID publishes after the copy, before the first delete.
        lockfiles["old-id"] = { nix: "v2\n" };
      }
    });

    await expect(
      Effect.runPromise(renameMachine({ ...options, target: "new-id" })),
    ).rejects.toThrow("changed while it was being renamed");
    expect(lockfiles).toEqual({ "old-id": { nix: "v2\n" }, "new-id": { nix: "v1\n" } });

    await Effect.runPromise(renameMachine(options));
    expect(deleted).toEqual(["old-id"]);
    expect(lockfiles).toEqual({ "new-id": { nix: "v2\n" } });
    await expect(lstat(options.pendingPath)).rejects.toThrow("ENOENT");
  });

  test("stops without deleting when both IDs changed after the copy", async () => {
    const { options } = await machineSetup("old-id");
    const lockfiles: Record<string, Record<string, string>> = { "old-id": { nix: "v1\n" } };
    const { deleted } = fakeWorker(lockfiles, [], (method) => {
      if (method === "DELETE" && lockfiles["old-id"]?.nix === "v1\n") {
        lockfiles["old-id"] = { nix: "old v2\n" };
      }
    });
    await expect(
      Effect.runPromise(renameMachine({ ...options, target: "new-id" })),
    ).rejects.toThrow("changed while it was being renamed");
    lockfiles["new-id"] = { nix: "new v2\n" };

    await expect(Effect.runPromise(renameMachine(options))).rejects.toThrow(
      "Both old-id/nix and new-id/nix changed",
    );
    expect(deleted).toEqual([]);
    expect(lockfiles).toEqual({ "old-id": { nix: "old v2\n" }, "new-id": { nix: "new v2\n" } });
  });
  test("a push that read the old ID lands before the rename deletes it", async () => {
    const { root, configPath, options } = await machineSetup("old-id");
    vi.stubEnv("OUTFITTING_CONFIG", configPath);
    vi.stubEnv("XDG_STATE_HOME", join(root, "xdg"));
    const lockfiles: Record<string, Record<string, string>> = { "old-id": { nix: "v1\n" } };
    // Hold the push's request until the rename deletes or has waited long enough to have done so.
    const deleting = Promise.withResolvers<void>();
    const { deleted } = fakeWorker(lockfiles, [], async (method, path) => {
      if (method === "DELETE") {
        deleting.resolve();
      }
      if (method === "PUT" && path === "lockfiles/old-id/nix") {
        pushInFlight.resolve();
        await Promise.race([deleting.promise, setTimeout(500)]);
      }
    });
    const pushInFlight = Promise.withResolvers<void>();
    const pushed = new TextEncoder().encode("v2\n").buffer;
    vi.stubGlobal("Bun", {
      file: () => ({ exists: async () => true, arrayBuffer: async () => pushed }),
    });
    const lock = join(root, "upload.lock");
    await writeFile(lock, "v2\n");

    const push = Effect.runPromise(pushLockfile({ kind: "nix", path: lock }));
    await pushInFlight.promise;
    const rename = Effect.runPromise(
      renameMachine({ ...options, target: "new-id" }).pipe(Effect.result),
    );
    await push;
    const first = await rename;

    expect(first._tag).toBe("Failure");
    expect(lockfiles["old-id"]).toEqual({ nix: "v2\n" });
    await Effect.runPromise(renameMachine(options));
    expect(deleted).toEqual(["old-id"]);
    expect(lockfiles).toEqual({ "new-id": { nix: "v2\n" } });
  });
});

describe("fleet remove", () => {
  const remove = async (machine: string, hook?: Parameters<typeof fakeWorker>[2]) => {
    await machineSetup("unused");
    vi.stubEnv("OUTFITTING_MACHINE_ID", "this-mac");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const lockfiles: Record<string, Record<string, string>> = {
      "this-mac": { nix: "mine\n" },
      "old-laptop": { nix: "old lock\n", bun: "old bun\n" },
      outfitting: { nix: "newest\n" },
    };
    const { deleted } = fakeWorker(lockfiles, ["this-mac", "status-only"], hook);
    const run = Effect.runPromise(
      removeMachine({ machine, yes: true }).pipe(Effect.provide(BunServices.layer)),
    );
    return { run, deleted, lockfiles };
  };

  test.each(["old-laptop", "status-only"])("deletes %s and nothing else", async (machine) => {
    const { run, deleted } = await remove(machine);
    await run;
    expect(deleted).toEqual([machine]);
  });

  test.each([
    ["this machine", "this-mac", "is this machine"],
    ["the fleet ID", "outfitting", "fleet-wide"],
    ["an ID nobody reported", "old-latpop", "has nothing for old-latpop"],
  ])("refuses %s", async (_, machine, message) => {
    const { run, deleted } = await remove(machine);
    await expect(run).rejects.toThrow(message);
    expect(deleted).toEqual([]);
  });

  test("keeps a machine that pushes before the delete arrives", async () => {
    let lockfiles: Record<string, Record<string, string>> = {};
    const started = await remove("old-laptop", (method) => {
      if (method === "DELETE") {
        lockfiles["old-laptop"] = { nix: "pushed meanwhile\n" };
      }
    });
    ({ lockfiles } = started);
    await expect(started.run).rejects.toThrow("still in use and was kept");
    expect(started.deleted).toEqual([]);
  });
});
