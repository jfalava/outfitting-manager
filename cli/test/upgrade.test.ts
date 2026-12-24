import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { Effect } from "effect";
import { describe, expect, test, vi } from "vitest";

import { extractZipBinary } from "@/upgrade/archive";
import {
  downloadBytesEffect,
  installReleaseEffect,
  replaceRunningExecutable,
} from "@/upgrade/install";
import { executablePath, releaseAssetFor } from "@/upgrade/platform";
import { latestCliReleaseEffect } from "@/upgrade/release";
import { RELEASE_PUBLIC_KEY, signedChecksum } from "@/upgrade/signature";
import { isNewerVersion, parseCliVersion } from "@/upgrade/version";

function appendBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function makeZip(fileName: string, contents: string): Uint8Array {
  const name = new TextEncoder().encode(fileName);
  const uncompressed = new TextEncoder().encode(contents);
  const compressed = new Uint8Array(deflateRawSync(uncompressed));
  const local = new Uint8Array(30 + name.length + compressed.length);
  const localView = new DataView(local.buffer);
  localView.setUint32(0, 0x04034b50, true);
  localView.setUint16(4, 20, true);
  localView.setUint16(8, 8, true);
  localView.setUint32(18, compressed.length, true);
  localView.setUint32(22, uncompressed.length, true);
  localView.setUint16(26, name.length, true);
  local.set(name, 30);
  local.set(compressed, 30 + name.length);

  const central = new Uint8Array(46 + name.length);
  const centralView = new DataView(central.buffer);
  centralView.setUint32(0, 0x02014b50, true);
  centralView.setUint16(4, 20, true);
  centralView.setUint16(6, 20, true);
  centralView.setUint16(10, 8, true);
  centralView.setUint32(20, compressed.length, true);
  centralView.setUint32(24, uncompressed.length, true);
  centralView.setUint16(28, name.length, true);
  central.set(name, 46);

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, 1, true);
  endView.setUint16(10, 1, true);
  endView.setUint32(12, central.length, true);
  endView.setUint32(16, local.length, true);
  return appendBytes([local, central, end]);
}

describe("self-update command helpers", () => {
  test("compares stable CLI versions", () => {
    expect(parseCliVersion("cli-v1.2.3")).toEqual([1, 2, 3]);
    expect(parseCliVersion("v1.2.3")).toEqual([1, 2, 3]);
    expect(isNewerVersion("1.3.0", "1.2.9")).toBe(true);
    expect(isNewerVersion("1.2.3", "1.2.3")).toBe(false);
    expect(isNewerVersion("1.2.2", "1.2.3")).toBe(false);
  });

  test("maps supported release assets", () => {
    expect(releaseAssetFor("darwin", "arm64")).toEqual({
      archive: "outfitting-manager-darwin-arm64.zip",
      executable: "outfitting-manager",
    });
    expect(releaseAssetFor("win32", "x64")).toEqual({
      archive: "outfitting-manager-windows-x64.zip",
      executable: "outfitting-manager.exe",
    });
    expect(() => releaseAssetFor("win32", "arm64")).toThrow("not supported");
    // The asset follows the running OS, so a wrong-build install corrects itself.
    expect(releaseAssetFor("linux", "arm64", true).archive).toBe(
      "outfitting-manager-nixos-arm64.zip",
    );
    expect(releaseAssetFor("linux", "x64", false).archive).toBe("outfitting-manager-linux-x64.zip");
  });

  test("only accepts the compiled executable as its replacement target", () => {
    expect(() => executablePath("/repo/index.ts", "/usr/bin/bun")).toThrow("compiled");
    expect(
      executablePath(
        "/$bunfs/root/outfitting-manager",
        "/Users/test/.local/bin/outfitting-manager",
      ),
    ).toBe("/Users/test/.local/bin/outfitting-manager");
    expect(
      executablePath(
        "B:\\~BUN\\root\\outfitting-manager.exe",
        "C:\\Users\\test\\.local\\bin\\outfitting-manager.exe",
      ),
    ).toBe("C:\\Users\\test\\.local\\bin\\outfitting-manager.exe");
  });

  test("swaps the Windows executable before returning, and keeps the old one when that fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "outfitting upgrade ' & "));
    const temporaryPath = join(root, "outfitting-manager.exe.upgrade-7");
    const targetPath = join(root, "outfitting-manager.exe");
    try {
      await writeFile(targetPath, "old", "utf8");
      await writeFile(temporaryPath, "new", "utf8");
      // Left by an earlier upgrade whose process has exited.
      await writeFile(`${targetPath}.old-3`, "older", "utf8");

      await replaceRunningExecutable(temporaryPath, targetPath, 7);
      expect(await readFile(targetPath, "utf8")).toBe("new");
      expect((await readdir(root)).toSorted()).toEqual([
        "outfitting-manager.exe",
        "outfitting-manager.exe.old-7",
      ]);

      // The download is gone, so the swap fails after moving the running one aside.
      await expect(replaceRunningExecutable(temporaryPath, targetPath, 8)).rejects.toThrow();
      expect(await readFile(targetPath, "utf8")).toBe("new");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("takes a checksum only from a file signed with the release key for that release", () => {
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
    const checksums = Buffer.from(
      `v1.2.0\n${"a".repeat(64)}  x-linux.zip\n${"b".repeat(64)}  linux.zip\n`,
    );
    const signature = sign("sha256", checksums, keys.privateKey);
    const release = { tag: "v1.2.0", archive: "linux.zip" };
    expect(signedChecksum(checksums, signature, release, publicKey)).toBe("b".repeat(64));

    const forged = Buffer.from(checksums.toString().replace(/b/g, "c"));
    expect(() => signedChecksum(forged, signature, release, publicKey)).toThrow("not valid");
    expect(() => signedChecksum(checksums, new Uint8Array(), release, publicKey)).toThrow(
      "not valid",
    );
    // An older signed release published again under a newer tag.
    expect(() =>
      signedChecksum(checksums, signature, { ...release, tag: "v1.3.0" }, publicKey),
    ).toThrow("carries the signed checksums of v1.2.0");
    expect(() =>
      signedChecksum(checksums, signature, { ...release, archive: "mac.zip" }, publicKey),
    ).toThrow("do not list mac.zip");
  });

  test("installs nothing from a release that another key signed", async () => {
    const root = await mkdtemp(join(tmpdir(), "outfitting-upgrade-"));
    const targetPath = join(root, "outfitting-manager");
    const checksums = Buffer.from(`v9.0.0\n${"a".repeat(64)}  linux.zip\n`);
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const files: Record<string, Uint8Array> = {
      "/SHA256SUMS": checksums,
      "/SHA256SUMS.sig": sign("sha256", checksums, privateKey),
    };
    vi.stubGlobal(
      "fetch",
      async (url: string) => new Response(Uint8Array.from(files[new URL(url).pathname] ?? [])),
    );
    try {
      await writeFile(targetPath, "running");
      await expect(
        Effect.runPromise(
          installReleaseEffect(
            {
              version: "9.0.0",
              tag: "v9.0.0",
              assetName: "linux.zip",
              assetUrl: "https://example.test/linux.zip",
              checksumsUrl: "https://example.test/SHA256SUMS",
              signatureUrl: "https://example.test/SHA256SUMS.sig",
              executableName: "outfitting-manager",
            },
            targetPath,
          ),
        ),
      ).rejects.toThrow("The signature of release v9.0.0 is not valid");
      expect(await readdir(root)).toEqual(["outfitting-manager"]);
      expect(await readFile(targetPath, "utf8")).toBe("running");
    } finally {
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("self-update and both installers hold the same P-256 release key", async () => {
    expect(createPublicKey(RELEASE_PUBLIC_KEY).asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    for (const installer of ["install.sh", "install.ps1"]) {
      const script = await readFile(
        new URL(`../../docs/public/${installer}`, import.meta.url),
        "utf8",
      );
      expect(script).toContain(RELEASE_PUBLIC_KEY.trim());
    }
  });

  test("extracts the expected executable from a deflated ZIP archive", () => {
    const archive = makeZip("outfitting-manager", "Mach-O test binary");

    expect(extractZipBinary(archive, "outfitting-manager")).toEqual(
      new TextEncoder().encode("Mach-O test binary"),
    );
    expect(() => extractZipBinary(archive, "unexpected-name")).toThrow("does not contain");
  });

  test("retries transient download failures", async () => {
    let attempts = 0;
    const fetcher = async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error("The socket connection was closed unexpectedly.");
      }
      return new Response(new Uint8Array([1, 2, 3]));
    };

    await expect(
      Effect.runPromise(
        downloadBytesEffect("https://example.test/asset", "Release asset", fetcher),
      ),
    ).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(attempts).toBe(3);
  });

  test("selects a stable CLI release and its zip assets", async () => {
    const asset = "outfitting-manager-linux-x64.zip";
    let requestUrl: string | undefined;
    const fetcher = async (input: string | URL | Request) => {
      requestUrl = String(input);
      return new Response(
        JSON.stringify([
          { draft: false, prerelease: false, tag_name: "docs-v99.0.0", assets: [] },
          { draft: false, prerelease: true, tag_name: "v98.0.0", assets: [] },
          {
            draft: false,
            prerelease: false,
            tag_name: "cli-v0.15.3",
            assets: [],
          },
          {
            draft: false,
            prerelease: false,
            tag_name: "v0.16.0",
            assets: [
              {
                name: asset,
                browser_download_url: "https://example.test/archive",
              },
              { name: "SHA256SUMS", browser_download_url: "https://example.test/sums" },
              { name: "SHA256SUMS.sig", browser_download_url: "https://example.test/sums.sig" },
            ],
          },
        ]),
      );
    };

    await expect(
      Effect.runPromise(latestCliReleaseEffect(asset, "outfitting-manager", fetcher)),
    ).resolves.toEqual({
      version: "0.16.0",
      tag: "v0.16.0",
      assetName: asset,
      assetUrl: "https://example.test/archive",
      checksumsUrl: "https://example.test/sums",
      signatureUrl: "https://example.test/sums.sig",
      executableName: "outfitting-manager",
    });
    expect(requestUrl).toBe(
      "https://api.github.com/repos/jfalava/outfitting-manager/releases?per_page=30",
    );
  });

  test.each([
    ["bridge first", ["cli-v0.16.0", "v0.16.0"]],
    ["v release first", ["v0.16.0", "cli-v0.16.0"]],
  ])("selects the v release over its cli-v bridge (%s)", async (_order, tags) => {
    const asset = "outfitting-manager-linux-x64.zip";
    const fetcher = async () =>
      new Response(
        JSON.stringify(
          tags.map((tag) => ({
            draft: false,
            prerelease: false,
            tag_name: tag,
            assets: [
              { name: asset, browser_download_url: `https://example.test/${tag}.zip` },
              { name: "SHA256SUMS", browser_download_url: `https://example.test/${tag}` },
              { name: "SHA256SUMS.sig", browser_download_url: `https://example.test/${tag}.sig` },
            ],
          })),
        ),
      );
    await expect(
      Effect.runPromise(latestCliReleaseEffect(asset, "outfitting-manager", fetcher)),
    ).resolves.toMatchObject({ version: "0.16.0", assetUrl: "https://example.test/v0.16.0.zip" });
  });

  test("does not silently downgrade to an older release when latest lacks this platform's asset", async () => {
    const asset = "outfitting-manager-linux-x64.zip";
    const fetcher = async () =>
      new Response(
        JSON.stringify([
          { draft: false, prerelease: false, tag_name: "cli-v0.4.0", assets: [] },
          {
            draft: false,
            prerelease: false,
            tag_name: "cli-v0.3.0",
            assets: [
              { name: asset, browser_download_url: "https://example.test/old.zip" },
              { name: "SHA256SUMS", browser_download_url: "https://example.test/old" },
              { name: "SHA256SUMS.sig", browser_download_url: "https://example.test/old.sig" },
            ],
          },
        ]),
      );
    await expect(
      Effect.runPromise(latestCliReleaseEffect(asset, "outfitting-manager", fetcher)),
    ).rejects.toThrow(
      `Release cli-v0.4.0 does not contain ${asset}, SHA256SUMS and SHA256SUMS.sig.`,
    );
  });

  test("rejects a release without signed checksums", async () => {
    const fetcher = async () =>
      new Response(
        JSON.stringify([
          {
            draft: false,
            prerelease: false,
            tag_name: "cli-v0.3.4",
            assets: [
              {
                name: "outfitting-manager-linux-x64.zip",
                browser_download_url: "https://example.test/archive",
              },
              {
                name: "outfitting-manager-linux-x64.zip.sha256",
                browser_download_url: "https://example.test/checksum",
              },
            ],
          },
        ]),
      );

    await expect(
      Effect.runPromise(
        latestCliReleaseEffect("outfitting-manager-linux-x64.zip", "outfitting-manager", fetcher),
      ),
    ).rejects.toThrow("does not contain outfitting-manager-linux-x64.zip");
  });
});
