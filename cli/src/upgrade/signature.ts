import { verify } from "node:crypto";

/** The file that lists a release's archives by SHA-256, and its signature beside it. */
export const CHECKSUMS_NAME = "SHA256SUMS";
export const SIGNATURE_NAME = `${CHECKSUMS_NAME}.sig`;

/**
 * Checks release signatures. docs/public/install.sh and install.ps1 hold the same key; the private
 * one is the RELEASE_SIGNING_KEY secret of the repository's `release` environment.
 */
export const RELEASE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyn2aWSefn20Msv5MNKRJlIy1C7qi
DIOv/FdQXlbjm89pzudKalwjFPuUpBXaKLQBZDmbr5dKiSafzu8+ShwyLA==
-----END PUBLIC KEY-----
`;

/**
 * The SHA-256 that a signed checksums file gives `archive`. The file starts with the release's tag,
 * so an older signed release cannot pass for a newer one.
 */
export function signedChecksum(
  checksums: Uint8Array,
  signature: Uint8Array,
  { tag, archive }: { readonly tag: string; readonly archive: string },
  publicKey = RELEASE_PUBLIC_KEY,
): string {
  if (!verify("sha256", checksums, publicKey, signature)) {
    throw new Error(`The signature of release ${tag} is not valid. Nothing was installed.`);
  }
  const [signedTag, ...lines] = new TextDecoder().decode(checksums).split("\n");
  if (signedTag !== tag) {
    throw new Error(
      `Release ${tag} carries the signed checksums of ${signedTag}. Nothing was installed.`,
    );
  }
  const checksum = lines
    .map((line) => /^([0-9a-f]{64}) [ *](.+)$/.exec(line))
    .find((match) => match?.[2] === archive)?.[1];
  if (checksum === undefined) {
    throw new Error(`The signed checksums of release ${tag} do not list ${archive}.`);
  }
  return checksum;
}
