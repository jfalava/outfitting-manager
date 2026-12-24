import { Effect, Option, Schema } from "effect";

import { toError } from "@/effect";
import { CliFailure } from "@/errors";
import { CHECKSUMS_NAME, SIGNATURE_NAME } from "@/upgrade/signature";
import { isNewerVersion } from "@/upgrade/version";

const RELEASES_URL = "https://api.github.com/repos/jfalava/outfitting-manager/releases?per_page=30";

const GitHubAssetSchema = Schema.Struct({
  name: Schema.String,
  browser_download_url: Schema.String,
});

const GitHubReleaseSchema = Schema.Struct({
  draft: Schema.Boolean,
  prerelease: Schema.Boolean,
  tag_name: Schema.String,
  assets: Schema.Array(GitHubAssetSchema),
});

type GitHubRelease = Schema.Schema.Type<typeof GitHubReleaseSchema>;
type GitHubAsset = Schema.Schema.Type<typeof GitHubAssetSchema>;
interface SelectedReleaseAsset {
  asset: GitHubAsset;
  checksums: GitHubAsset;
  signature: GitHubAsset;
}

const ReleaseListSchema = Schema.Array(Schema.Unknown);
const decodeReleaseList = Schema.decodeUnknownOption(ReleaseListSchema);
const decodeGitHubRelease = Schema.decodeUnknownOption(GitHubReleaseSchema);

export interface CliRelease {
  version: string;
  tag: string;
  assetName: string;
  assetUrl: string;
  checksumsUrl: string;
  signatureUrl: string;
  executableName: string;
}

export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function selectReleaseAsset(
  release: GitHubRelease,
  assetName: string,
): SelectedReleaseAsset | undefined {
  const named = (name: string) => release.assets.find((asset) => asset.name === name);
  const asset = named(assetName);
  const checksums = named(CHECKSUMS_NAME);
  const signature = named(SIGNATURE_NAME);
  return asset && checksums && signature ? { asset, checksums, signature } : undefined;
}

// Releases are tagged v<version>; releases up to 0.15.3 were tagged cli-v<version>.
// Both are read so the newest version wins whichever prefix it has. The first v release
// also has a cli-v bridge with the same version and assets; the v release wins that tie.
const CLI_TAG = /^(?:cli-)?v(\d+\.\d+\.\d+)$/;

function outranks(candidate: GitHubRelease, current: GitHubRelease): boolean {
  if (isNewerVersion(candidate.tag_name, current.tag_name)) {
    return true;
  }
  return (
    !isNewerVersion(current.tag_name, candidate.tag_name) && candidate.tag_name.startsWith("v")
  );
}

function newestRelease(releases: ReadonlyArray<GitHubRelease>): GitHubRelease | undefined {
  return releases.reduce<GitHubRelease | undefined>(
    (newest, candidate) => (!newest || outranks(candidate, newest) ? candidate : newest),
    undefined,
  );
}

export const latestCliReleaseEffect = Effect.fn("upgrade.latestCliRelease")(function* (
  assetName: string,
  executableName: string,
  fetcher: Fetcher = fetch,
): Effect.fn.Return<CliRelease, CliFailure> {
  const response = yield* Effect.tryPromise({
    try: () =>
      fetcher(RELEASES_URL, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "outfitting-manager",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      }),
    catch: toError,
  });
  if (!response.ok) {
    return yield* new CliFailure({
      message: `GitHub release check failed with HTTP ${response.status}.`,
    });
  }

  const raw: unknown = yield* Effect.tryPromise({ try: () => response.json(), catch: toError });
  const body = decodeReleaseList(raw);
  if (Option.isNone(body)) {
    return yield* new CliFailure({ message: "GitHub returned an invalid releases response." });
  }

  const releases = body.value.flatMap((candidate) => {
    const decoded = decodeGitHubRelease(candidate);
    if (Option.isNone(decoded)) {
      return [];
    }
    return [decoded.value];
  });
  const stableReleases = releases.filter(
    (candidate) => !candidate.draft && !candidate.prerelease && CLI_TAG.test(candidate.tag_name),
  );
  const release = newestRelease(stableReleases);
  if (!release) {
    return yield* new CliFailure({
      message: "No stable outfitting-manager CLI release was found.",
    });
  }

  const assets = selectReleaseAsset(release, assetName);
  if (!assets) {
    return yield* new CliFailure({
      message: `Release ${release.tag_name} does not contain ${assetName}, ${CHECKSUMS_NAME} and ${SIGNATURE_NAME}.`,
    });
  }

  return {
    version: release.tag_name.replace(CLI_TAG, "$1"),
    tag: release.tag_name,
    assetName,
    assetUrl: assets.asset.browser_download_url,
    checksumsUrl: assets.checksums.browser_download_url,
    signatureUrl: assets.signature.browser_download_url,
    executableName,
  };
});
