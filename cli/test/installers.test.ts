import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, test } from "vitest";

const shellInstaller = fileURLToPath(new URL("../../docs/public/install.sh", import.meta.url));
const powershellInstaller = fileURLToPath(
  new URL("../../docs/public/install.ps1", import.meta.url),
);
const roots: string[] = [];
const linuxArchive = "outfitting-manager-linux-x64.zip";
const windowsArchive = "outfitting-manager-windows-x64.zip";

function tool(name: string) {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .flatMap((directory) => [join(directory, name), join(directory, `${name}.exe`)])
    .find((candidate) => existsSync(candidate));
}

const sh = tool("sh");
const zip = tool("zip");
const pwsh = tool("pwsh");
const shellTools = [
  "jq",
  "openssl",
  "unzip",
  "cp",
  "rm",
  "mktemp",
  "mkdir",
  "chmod",
  "mv",
  "awk",
  "grep",
];
const hashTool = tool("sha256sum") ? "sha256sum" : "shasum";
const canRunShell =
  process.platform !== "win32" && sh && zip && [...shellTools, hashTool].every(tool);

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function isolatedRoot() {
  const root = await mkdtemp(join(tmpdir(), "outfitting-installers-test-"));
  roots.push(root);
  return root;
}

const signedNames = (archive: string) => [archive, "SHA256SUMS", "SHA256SUMS.sig"];

/** The release key of these tests, whose public half replaces the one in the installers. */
const releaseKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicKey = releaseKeys.publicKey.export({ type: "spki", format: "pem" }).toString().trim();

/** A copy of `installer` that trusts the tests' key. */
async function testInstaller(installer: string, directory: string, name: string) {
  const path = join(directory, name);
  const script = await readFile(installer, "utf8");
  const pinned = /-----BEGIN PUBLIC KEY-----[^']*-----END PUBLIC KEY-----/;
  expect(script).toMatch(pinned);
  await writeFile(path, script.replace(pinned, publicKey));
  return path;
}

/** `checksums` signed with the tests' key, or with a key nobody trusts. */
const signatureOf = (checksums: string, trusted: boolean) =>
  sign(
    "sha256",
    Buffer.from(checksums),
    trusted
      ? releaseKeys.privateKey
      : generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey,
  );

function release(tag: string, archive: string, names = signedNames(archive)) {
  // Deliberately reordered keys and nested metadata: JSON layout must not affect selection.
  return {
    assets: names.map((name) => ({
      browser_download_url: `https://downloads.test/${tag}/${name}`,
      name,
    })),
    body: 'Release notes mention "tag_name" and "assets".',
    prerelease: false,
    tag_name: tag,
    draft: false,
  };
}

type Release = ReturnType<typeof release>;

async function shellFixture(
  releases: Release[],
  selectedTag = "cli-v1.0.0",
  {
    archive = linuxArchive,
    osRelease = 'ID=ubuntu\nID_LIKE="debian"\n',
    badChecksum = false,
    trusted = true,
    signedTag = selectedTag,
    listed = linuxArchive,
  } = {},
) {
  const root = await isolatedRoot();
  const bin = join(root, "bin");
  const home = join(root, "home");
  const temporary = join(root, "tmp");
  const downloads = join(root, "downloads", selectedTag);
  await Promise.all(
    [bin, temporary, downloads, join(home, ".local/bin")].map((path) =>
      mkdir(path, { recursive: true }),
    ),
  );
  await Promise.all([...shellTools, hashTool].map((name) => symlink(tool(name)!, join(bin, name))));
  await writeFile(join(root, "releases.json"), JSON.stringify(releases));
  await writeFile(join(root, "requests"), "");
  const existingBinary = join(home, ".local/bin/outfitting-manager");
  await writeFile(existingBinary, "existing binary\n");
  const content = `binary from ${selectedTag}\n`;
  await writeFile(join(downloads, "outfitting-manager"), content);
  const archivePath = join(downloads, archive);
  const zipped = spawnSync(zip!, ["-q", archivePath, "outfitting-manager"], { cwd: downloads });
  expect(zipped.status).toBe(0);
  const hash = createHash("sha256")
    .update(await readFile(archivePath))
    .digest("hex");
  // Another platform's line comes first, as in a real release.
  const checksums = `${signedTag}\n${"1".repeat(64)}  outfitting-manager-darwin-arm64.zip\n${badChecksum ? "0".repeat(64) : hash}  ${listed}\n`;
  await writeFile(join(downloads, "SHA256SUMS"), checksums);
  await writeFile(join(downloads, "SHA256SUMS.sig"), signatureOf(checksums, trusted));
  const installer = await testInstaller(shellInstaller, root, "install.sh");
  await writeFile(join(root, "os-release"), osRelease);
  await writeFile(
    join(bin, "uname"),
    `#!${sh}\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; *) exit 1;; esac\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(bin, "curl"),
    `#!${sh}
set -eu
url= output=
while [ "$#" -gt 0 ]; do
  case "$1" in
    https://*) url=$1; shift;;
    --output) output=$2; shift 2;;
    *) shift;;
  esac
done
printf '%s\\n' "$url" >> "$FIXTURE_ROOT/requests"
case "$url" in
  'https://api.github.com/repos/jfalava/outfitting-manager/releases?per_page=30')
    cp "$FIXTURE_ROOT/releases.json" "$output";;
  https://github.com/jfalava/outfitting-manager/releases/download/*)
    relative=\${url#https://github.com/jfalava/outfitting-manager/releases/download/}
    cp "$FIXTURE_ROOT/downloads/$relative" "$output";;
  *) echo "Unexpected URL: $url" >&2; exit 1;;
esac
`,
    { mode: 0o755 },
  );
  return {
    root,
    bin,
    home,
    temporary,
    existingBinary,
    content,
    run: () =>
      spawnSync(sh!, [installer], {
        env: {
          PATH: bin,
          HOME: home,
          TMPDIR: temporary,
          FIXTURE_ROOT: root,
          OUTFITTING_OS_RELEASE: join(root, "os-release"),
        },
        encoding: "utf8",
        timeout: 10000,
      }),
  };
}

describe.skipIf(!canRunShell)(
  "shell installer (real script, isolated commands and downloads)",
  () => {
    test("installs verified content from compact, reordered JSON and ignores nonstable releases", async () => {
      const selected = "v1.0.0";
      const fixture = await shellFixture(
        [
          { ...release("v99.0.0", linuxArchive), draft: true },
          release(selected, linuxArchive),
          { ...release("cli-v98.0.0", linuxArchive), prerelease: true },
          release("v100.0.0-beta.1", linuxArchive),
          release("docs-v101.0.0", linuxArchive),
        ],
        selected,
      );
      const result = fixture.run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Installed outfitting-manager 1.0.0");
      expect(await readFile(fixture.existingBinary, "utf8")).toBe(fixture.content);
      expect((await readFile(join(fixture.root, "requests"), "utf8")).trim().split("\n")).toEqual([
        "https://api.github.com/repos/jfalava/outfitting-manager/releases?per_page=30",
        `https://github.com/jfalava/outfitting-manager/releases/download/${selected}/SHA256SUMS`,
        `https://github.com/jfalava/outfitting-manager/releases/download/${selected}/SHA256SUMS.sig`,
        `https://github.com/jfalava/outfitting-manager/releases/download/${selected}/${linuxArchive}`,
      ]);
      expect(await readdir(fixture.temporary)).toEqual([]);
      expect(await readdir(join(fixture.home, ".local/bin"))).toEqual(["outfitting-manager"]);
    });

    test("downloads the NixOS build on NixOS", async () => {
      const nixosArchive = "outfitting-manager-nixos-x64.zip";
      const fixture = await shellFixture(
        [release("cli-v1.0.0", linuxArchive, [linuxArchive, ...signedNames(nixosArchive)])],
        "cli-v1.0.0",
        { archive: nixosArchive, listed: nixosArchive, osRelease: "NAME=NixOS\nID=nixos\n" },
      );
      const result = fixture.run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Installed outfitting-manager 1.0.0");
      expect(await readFile(fixture.existingBinary, "utf8")).toBe(fixture.content);
      expect(await readFile(join(fixture.root, "requests"), "utf8")).toContain(
        `/cli-v1.0.0/${nixosArchive}`,
      );
    });

    test.each([
      ["cli-v2.0.0", "cli-v10.0.0"],
      ["cli-v1.9.0", "cli-v1.10.0"],
      ["cli-v1.0.9", "cli-v1.0.10"],
      // v<version> replaced cli-v<version>: the version decides, not the prefix.
      ["cli-v0.15.3", "v0.16.0"],
      ["v1.9.0", "cli-v1.10.0"],
    ])("orders %s before %s numerically regardless of API order", async (older, newer) => {
      const fixture = await shellFixture(
        [release(newer, linuxArchive), release(older, linuxArchive)],
        newer,
      );
      const result = fixture.run();
      expect(result.status, result.stderr).toBe(0);
      expect(await readFile(fixture.existingBinary, "utf8")).toBe(fixture.content);
    });

    // The first v release is mirrored as a cli-v bridge with the same version.
    test.each([
      ["bridge first", ["cli-v0.16.0", "v0.16.0"]],
      ["v release first", ["v0.16.0", "cli-v0.16.0"]],
    ])("installs the v release over its cli-v bridge (%s)", async (_order, tags) => {
      const fixture = await shellFixture(
        tags.map((tag) => release(tag, linuxArchive)),
        "v0.16.0",
      );
      const result = fixture.run();
      expect(result.status, result.stderr).toBe(0);
      expect(await readFile(join(fixture.root, "requests"), "utf8")).toContain(
        `/releases/download/v0.16.0/${linuxArchive}`,
      );
    });

    test.each(signedNames(linuxArchive))(
      "fails on newest release missing %s instead of falling back",
      async (missing) => {
        const fixture = await shellFixture([
          release("cli-v1.0.0", linuxArchive),
          release(
            "v2.0.0",
            linuxArchive,
            signedNames(linuxArchive).filter((name) => name !== missing),
          ),
        ]);
        const result = fixture.run();
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(`Release v2.0.0 is missing ${missing}.`);
        expect(
          (await readFile(join(fixture.root, "requests"), "utf8")).trim().split("\n"),
        ).toHaveLength(1);
        expect(await readFile(fixture.existingBinary, "utf8")).toBe("existing binary\n");
        expect(await readdir(fixture.temporary)).toEqual([]);
      },
    );

    test.each([
      ["a checksum that does not match", { badChecksum: true }, "SHA-256 verification failed"],
      ["another key's signature", { trusted: false }, "signature of release cli-v1.0.0 is not"],
      [
        "an older release's checksums",
        { signedTag: "cli-v0.9.0" },
        "carries the signed checksums of cli-v0.9.0",
      ],
      ["checksums without the archive", { listed: "other.zip" }, `do not list ${linuxArchive}`],
    ])("%s leaves the existing binary and no temporary files", async (_, options, message) => {
      const fixture = await shellFixture(
        [release("cli-v1.0.0", linuxArchive)],
        "cli-v1.0.0",
        options,
      );
      const result = fixture.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(await readFile(fixture.existingBinary, "utf8")).toBe("existing binary\n");
      expect(await readdir(fixture.temporary)).toEqual([]);
      expect(await readdir(join(fixture.home, ".local/bin"))).toEqual(["outfitting-manager"]);
    });

    test.each(["jq", "openssl"])("requires %s before any network request", async (name) => {
      const fixture = await shellFixture([release("cli-v1.0.0", linuxArchive)]);
      await rm(join(fixture.bin, name));
      const result = fixture.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`${name} is required.`);
      expect(await readFile(join(fixture.root, "requests"), "utf8")).toBe("");
    });

    test("reports when no stable CLI release exists", async () => {
      const fixture = await shellFixture([{ ...release("cli-v1.0.0", linuxArchive), draft: true }]);
      const result = fixture.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("No stable CLI release was found.");
    });
  },
);

// Execute the actual selection statements via the PowerShell AST. This avoids the
// Windows/x64 guard and persistent user PATH writes on non-Windows test hosts.
const powershellSelection = `
$ErrorActionPreference = 'Stop'
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:INSTALLER, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw ($parseErrors | Out-String) }
$statements = $ast.EndBlock.Statements
$start = $statements | Where-Object { $_ -is [System.Management.Automation.Language.AssignmentStatementAst] -and $_.Left.VariablePath.UserPath -eq 'repository' } | Select-Object -First 1
$end = $statements | Where-Object { $_ -is [System.Management.Automation.Language.AssignmentStatementAst] -and $_.Left.VariablePath.UserPath -eq 'temporaryDirectory' } | Select-Object -First 1
if (-not $start -or -not $end) { throw 'Selection boundaries not found' }
# Like the real cmdlet, return a JSON array as one object instead of its items.
function Invoke-RestMethod { param($Uri, $Headers); Get-Content -LiteralPath $env:RELEASES -Raw | ConvertFrom-Json -NoEnumerate }
$selection = $ast.Extent.Text.Substring($start.Extent.StartOffset, $end.Extent.StartOffset - $start.Extent.StartOffset)
. ([scriptblock]::Create($selection))
@{ tag = $release.tag_name; archive = $archiveAsset.browser_download_url; checksums = $checksumsAsset.browser_download_url; signature = $signatureAsset.browser_download_url } | ConvertTo-Json -Compress
`;

async function selectPowershell(releases: Release[]) {
  const root = await isolatedRoot();
  const releasesPath = join(root, "releases.json");
  await writeFile(releasesPath, JSON.stringify(releases));
  return spawnSync(
    pwsh!,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", powershellSelection],
    {
      env: {
        ...process.env,
        INSTALLER: powershellInstaller,
        RELEASES: releasesPath,
        HOME: root,
        TMPDIR: root,
      },
      encoding: "utf8",
      timeout: 20000,
    },
  );
}

describe.skipIf(!pwsh)("PowerShell installer selection and parsing", () => {
  test.each([
    ["cli-v2.0.0", "cli-v10.0.0"],
    ["cli-v1.9.0", "cli-v1.10.0"],
    ["cli-v1.0.9", "cli-v1.0.10"],
    // v<version> replaced cli-v<version>: the version decides, not the prefix.
    ["cli-v0.15.3", "v0.16.0"],
    ["v1.9.0", "cli-v1.10.0"],
  ])(
    "selects %s before %s numerically and resolves matching assets",
    async (older, newer) => {
      const result = await selectPowershell([
        release(newer, windowsArchive),
        release(older, windowsArchive),
        { ...release("cli-v99.0.0", windowsArchive), draft: true },
        { ...release("cli-v98.0.0", windowsArchive), prerelease: true },
        release("v100.0.0-rc.1", windowsArchive),
        release("docs-v101.0.0", windowsArchive),
      ]);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        tag: newer,
        archive: `https://downloads.test/${newer}/${windowsArchive}`,
        checksums: `https://downloads.test/${newer}/SHA256SUMS`,
        signature: `https://downloads.test/${newer}/SHA256SUMS.sig`,
      });
    },
    30000,
  );

  test.each([
    ["bridge first", ["cli-v0.16.0", "v0.16.0"]],
    ["v release first", ["v0.16.0", "cli-v0.16.0"]],
  ])(
    "selects the v release over its cli-v bridge (%s)",
    async (_order, tags) => {
      const result = await selectPowershell(tags.map((tag) => release(tag, windowsArchive)));
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ tag: "v0.16.0" });
    },
    30000,
  );

  test.each(signedNames(windowsArchive))(
    "fails on newest release missing %s instead of falling back",
    async (missing) => {
      const result = await selectPowershell([
        release("cli-v1.0.0", windowsArchive),
        release(
          "v2.0.0",
          windowsArchive,
          signedNames(windowsArchive).filter((name) => name !== missing),
        ),
      ]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`Release v2.0.0 is missing ${missing}.`);
    },
    30000,
  );

  test("reports when no stable CLI release exists", async () => {
    const result = await selectPowershell([]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No stable CLI release was found.");
  }, 30000);

  // The statements from the downloads to the archive check, with the downloads read from a folder.
  const verification = `
$ErrorActionPreference = 'Stop'
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:INSTALLER, [ref]$null, [ref]$null)
$text = $ast.Extent.Text
$key = $ast.FindAll({ $args[0] -is [System.Management.Automation.Language.AssignmentStatementAst] -and $args[0].Left.Extent.Text -eq '$publicKey' }, $true)[0].Extent.Text
$body = ($ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.TryStatementAst] })[0].Body.Extent.Text
$checks = $body.Substring(1, $body.IndexOf('$extractDirectory =') - 1)
function Invoke-WebRequest { param($Uri, $OutFile, $Headers); Copy-Item -LiteralPath (Join-Path $env:DOWNLOADS (Split-Path $Uri -Leaf)) -Destination $OutFile }
$archiveName = '${windowsArchive}'
$release = @{ tag_name = 'v1.0.0' }
$archiveAsset = @{ browser_download_url = "https://x.test/$archiveName" }
$checksumsAsset = @{ browser_download_url = 'https://x.test/SHA256SUMS' }
$signatureAsset = @{ browser_download_url = 'https://x.test/SHA256SUMS.sig' }
$temporaryDirectory = $env:WORK
. ([scriptblock]::Create($key))
. ([scriptblock]::Create($checks))
'verified'
`;

  test.each([
    ["a signed release", {}, undefined],
    ["a checksum that does not match", { badChecksum: true }, "SHA-256 verification failed"],
    ["another key's signature", { trusted: false }, "signature of release v1.0.0 is not valid"],
    ["an older release's checksums", { tag: "v0.9.0" }, "carries the signed checksums of v0.9.0"],
    ["checksums without the archive", { listed: "other.zip" }, `do not list ${windowsArchive}`],
  ])(
    "verifies %s",
    async (_, options, failure) => {
      const { badChecksum, trusted, tag, listed } = {
        badChecksum: false,
        trusted: true,
        tag: "v1.0.0",
        listed: windowsArchive,
        ...options,
      };
      const root = await isolatedRoot();
      const downloads = join(root, "downloads");
      const work = join(root, "work");
      await Promise.all([mkdir(downloads), mkdir(work)]);
      const hash = createHash("sha256").update("archive").digest("hex");
      const checksums = `${tag}\n${"1".repeat(64)}  outfitting-manager-linux-x64.zip\n${badChecksum ? "0".repeat(64) : hash}  ${listed}\n`;
      await writeFile(join(downloads, windowsArchive), "archive");
      await writeFile(join(downloads, "SHA256SUMS"), checksums);
      await writeFile(join(downloads, "SHA256SUMS.sig"), signatureOf(checksums, trusted));
      const result = spawnSync(
        pwsh!,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", verification],
        {
          env: {
            ...process.env,
            INSTALLER: await testInstaller(powershellInstaller, root, "install.ps1"),
            DOWNLOADS: downloads,
            WORK: work,
            HOME: root,
            TMPDIR: root,
          },
          encoding: "utf8",
          timeout: 20000,
        },
      );
      if (failure === undefined) {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe("verified");
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(failure);
      }
    },
    30000,
  );
});
