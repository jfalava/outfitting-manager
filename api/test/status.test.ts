import { createHash } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { app } from "@/index";

import { storage } from "./storage";

const base = "http://worker.test";
const first = "a".repeat(32);
const second = "b".repeat(32);
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

function client() {
  const { env } = storage();
  /** `null` sends no fingerprint, as a CLI released before fingerprints does. */
  const headers = (fingerprint: string | null = null, takeOver = false) => {
    const result = new Headers({ Authorization: "Bearer token" });
    if (fingerprint !== null) {
      result.set("Outfitting-Fingerprint", fingerprint);
    }
    if (takeOver) {
      result.set("Outfitting-Take-Over", "true");
    }
    return result;
  };
  const machinePath = (machine: string) => encodeURIComponent(machine);
  return {
    env,
    pushStatus: (
      machine: string,
      sections: Record<string, { measured_at: number; data: unknown }>,
      fingerprint: string | null = first,
      takeOver = false,
    ) =>
      app.request(
        `${base}/status/${machinePath(machine)}`,
        {
          method: "PUT",
          body: JSON.stringify({ schema: 1, cli_version: "0.21.0", sections }),
          headers: headers(fingerprint, takeOver),
        },
        env,
      ),
    pushLockfile: (
      machine: string,
      body: string,
      fingerprint: string | null = null,
      takeOver = false,
    ) =>
      app.request(
        `${base}/lockfiles/${machinePath(machine)}/nix`,
        { method: "PUT", body, headers: headers(fingerprint, takeOver) },
        env,
      ),
    pullLockfile: (machine: string) =>
      app.request(`${base}/lockfiles/${machinePath(machine)}/nix`, { headers: headers() }, env),
    status: async () => {
      const response = await app.request(`${base}/status`, { headers: headers() }, env);
      expect(response.status).toBe(200);
      const body: {
        machines: Array<{
          machine: string;
          sections: Record<string, { measured_at: number; data: unknown }>;
        }>;
      } = await response.json();
      return body.machines;
    },
    /** `heads` names each current lockfile's hash by kind, as the caller last read them; `null` sends no body. */
    deleteMachine: (
      machine: string,
      fingerprint: string | null = first,
      heads: Record<string, string> | null = {},
      takeOver = false,
    ) =>
      app.request(
        `${base}/machines/${machinePath(machine)}`,
        {
          method: "DELETE",
          headers: headers(fingerprint, takeOver),
          body: heads === null ? undefined : JSON.stringify({ heads }),
        },
        env,
      ),
  };
}

describe("PUT /status/:machine", () => {
  test("keeps the newest measurement of each section and leaves unsent sections alone", async () => {
    const api = client();
    await api.pushStatus("oci-box", {
      machine: { measured_at: 200, data: { version: "new" } },
      backups: { measured_at: 50, data: { jobs: 3 } },
    });

    const response = await api.pushStatus("oci-box", {
      machine: { measured_at: 100, data: { version: "old" } },
      backups: { measured_at: 60, data: { jobs: 4 } },
    });
    expect(await response.json()).toEqual({ accepted: ["backups"], ignored: ["machine"] });

    // A section measured at the same instant is not newer.
    await api.pushStatus("oci-box", { backups: { measured_at: 60, data: { jobs: 99 } } });

    const [machine] = await api.status();
    expect(machine?.sections.machine).toMatchObject({ measured_at: 200, data: { version: "new" } });
    expect(machine?.sections.backups).toMatchObject({ measured_at: 60, data: { jobs: 4 } });
  });

  test.each([
    ["an invalid section name", { "Bad Name": { measured_at: 1, data: null } }],
    [
      "a measurement from the future",
      { machine: { measured_at: Date.now() + 3_600_000, data: 1 } },
    ],
    ["a fractional timestamp", { machine: { measured_at: 1.5, data: 1 } }],
  ])("refuses %s without storing anything", async (_, sections) => {
    const api = client();
    const response = await api.pushStatus("oci-box", sections);
    expect(response.status).toBe(400);
    expect(await api.status()).toEqual([]);
  });

  test("requires a fingerprint and refuses the fleet ID", async () => {
    const api = client();
    const sections = { machine: { measured_at: 1, data: 1 } };
    expect((await api.pushStatus("oci-box", sections, null)).status).toBe(400);
    expect((await api.pushStatus("outfitting", sections)).status).toBe(400);
    expect(await api.status()).toEqual([]);
  });
});

describe("machine fingerprints", () => {
  test("a second machine cannot push under a held ID until it takes the ID over", async () => {
    const api = client();
    const sections = { machine: { measured_at: 1, data: "first" } };
    expect((await api.pushStatus("mac", sections, first)).status).toBe(200);

    const newer = {
      machine: { measured_at: 3, data: "refused" },
      backups: { measured_at: 3, data: "refused" },
    };
    expect((await api.pushStatus("mac", newer, second)).status).toBe(409);
    const [held] = await api.status();
    expect(Object.keys(held?.sections ?? {})).toEqual(["machine"]);
    expect(held?.sections.machine).toMatchObject({ measured_at: 1, data: "first" });
    expect((await api.pushLockfile("mac", "other lock\n", second)).status).toBe(409);
    expect((await api.pullLockfile("mac")).status).toBe(404);

    const takeOver = { machine: { measured_at: 2, data: "second" } };
    expect((await api.pushStatus("mac", takeOver, second, true)).status).toBe(200);
    expect((await api.pushLockfile("mac", "first lock\n", first)).status).toBe(409);
    expect((await api.status())[0]?.sections.machine?.data).toBe("second");
  });

  test("pushes without a fingerprint and pushes to the fleet ID are not guarded", async () => {
    const api = client();
    await api.pushStatus("mac", { machine: { measured_at: 1, data: 1 } }, first);

    expect((await api.pushLockfile("mac", "from an older CLI\n")).status).toBe(200);
    expect((await api.pushLockfile("outfitting", "fonts from one\n", first)).status).toBe(200);
    expect((await api.pushLockfile("outfitting", "fonts from another\n", second)).status).toBe(200);
  });
});

describe("DELETE /machines/:machine", () => {
  test("forgets one machine and leaves an ID that starts with the same text", async () => {
    const api = client();
    await api.pushLockfile("jfalava", "short id lock\n", first);
    await api.pushStatus("jfalava", { machine: { measured_at: 1, data: 1 } }, first);
    await api.pushLockfile("jfalava:aarch64-darwin", "long id lock\n", second);
    await api.pushStatus(
      "jfalava:aarch64-darwin",
      { machine: { measured_at: 1, data: 2 } },
      second,
    );

    expect(
      (await api.deleteMachine("jfalava", first, { nix: hashOf("short id lock\n") })).status,
    ).toBe(204);

    expect((await api.pullLockfile("jfalava")).status).toBe(404);
    expect(await (await api.pullLockfile("jfalava:aarch64-darwin")).text()).toBe("long id lock\n");
    expect((await api.status()).map(({ machine }) => machine)).toEqual(["jfalava:aarch64-darwin"]);

    // The fingerprint is forgotten too, so the ID is free for another machine.
    expect(
      (await api.pushStatus("jfalava", { machine: { measured_at: 2, data: 3 } }, second)).status,
    ).toBe(200);
  });

  test("a push that lands right after the deletion's D1 batch keeps its blob", async () => {
    const api = client();
    expect((await api.pushLockfile("mac", "lock\n", first)).status).toBe(200);

    // Hold the deletion right after its D1 batch commits, and push the same file meanwhile.
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const batch = api.env.DB.batch.bind(api.env.DB);
    vi.spyOn(api.env.DB, "batch")
      // The first batch claims the ID, the second one deletes.
      .mockImplementationOnce(batch)
      .mockImplementationOnce(async (statements) => {
        const results = await batch(statements);
        committed.resolve();
        await resume.promise;
        return results;
      });
    const deletion = api.deleteMachine("mac", first, { nix: hashOf("lock\n") });
    await committed.promise;
    expect((await api.pushLockfile("mac", "lock\n", first)).status).toBe(200);
    resume.resolve();
    expect((await deletion).status).toBe(204);

    const pulled = await api.pullLockfile("mac");
    expect(pulled.status).toBe(200);
    expect(await pulled.text()).toBe("lock\n");
  });

  test("deletes nothing unless the current lockfiles are exactly the ones it names", async () => {
    const api = client();
    await api.pushLockfile("mac", "v1\n", first);
    await api.pushStatus("mac", { machine: { measured_at: 1, data: 1 } }, first);
    // A push the deleting caller has not seen.
    await api.pushLockfile("mac", "v2\n", first);

    const stale: Record<string, string>[] = [
      { nix: hashOf("v1\n") },
      {},
      { nix: hashOf("v2\n"), bun: hashOf("v2\n") },
    ];
    for (const heads of stale) {
      expect((await api.deleteMachine("mac", first, heads)).status).toBe(412);
      expect(await (await api.pullLockfile("mac")).text()).toBe("v2\n");
      expect((await api.status()).map(({ machine }) => machine)).toEqual(["mac"]);
    }
    expect((await api.deleteMachine("mac", first, null)).status).toBe(400);

    expect((await api.deleteMachine("mac", first, { nix: hashOf("v2\n") })).status).toBe(204);
    expect((await api.pullLockfile("mac")).status).toBe(404);
    expect(await api.status()).toEqual([]);

    // A machine with no lockfiles keeps its status when the caller expected one.
    await api.pushStatus("box", { machine: { measured_at: 1, data: 1 } }, first);
    expect((await api.deleteMachine("box", first, { nix: hashOf("v2\n") })).status).toBe(412);
    expect((await api.status()).map(({ machine }) => machine)).toEqual(["box"]);
  });

  test("an ID only an older CLI pushed can be deleted, a held one only by its holder", async () => {
    const api = client();
    await api.pushLockfile("legacy", "lock\n");
    expect((await api.deleteMachine("legacy", second, { nix: hashOf("lock\n") })).status).toBe(204);
    expect((await api.pullLockfile("legacy")).status).toBe(404);

    await api.pushStatus("held", { machine: { measured_at: 1, data: 1 } }, first);
    expect((await api.deleteMachine("held", second)).status).toBe(409);
    expect((await api.deleteMachine("outfitting", first)).status).toBe(400);
    expect((await api.status()).map(({ machine }) => machine)).toEqual(["held"]);
  });

  test("taking over deletes another machine's ID, and a refused delete leaves it with its machine", async () => {
    const api = client();
    await api.pushLockfile("old-laptop", "v1\n", first);
    // The laptop is still in use: it pushes after the caller read its lockfiles.
    await api.pushLockfile("old-laptop", "v2\n", first);
    expect(
      (await api.deleteMachine("old-laptop", second, { nix: hashOf("v1\n") }, true)).status,
    ).toBe(412);
    expect((await api.pushLockfile("old-laptop", "v3\n", first)).status).toBe(200);

    expect(
      (await api.deleteMachine("old-laptop", second, { nix: hashOf("v3\n") }, true)).status,
    ).toBe(204);
    expect((await api.pullLockfile("old-laptop")).status).toBe(404);
    expect((await api.deleteMachine("outfitting", second, {}, true)).status).toBe(400);
  });
});
