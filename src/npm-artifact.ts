import { createHash, timingSafeEqual } from "node:crypto";

export type ArtifactFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;

export class PublicArtifactError extends Error {
  constructor(readonly causeCode: "input" | "integrity" | "install-unavailable") { super(causeCode); }
}

export function publicURL(value: unknown, hosts: readonly string[], base?: string): string {
  if (typeof value !== "string") throw new PublicArtifactError("integrity");
  let url: URL;
  try { url = new URL(value, base); }
  catch { throw new PublicArtifactError("integrity"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hosts.includes(url.hostname)) throw new PublicArtifactError("integrity");
  return url.href;
}
export async function publicArtifactBytes(fetcher: ArtifactFetch, url: string, signal: AbortSignal, cap: number, accept: "application/json" | "application/octet-stream" = "application/octet-stream"): Promise<Buffer> {
  // Public requests never consult account credentials or forward authentication on redirects.
  let response: Response | undefined;
  for (let redirects = 0; redirects <= 4; redirects++) {
    response = await fetcher(url, { signal, credentials: "omit", redirect: "manual", headers: { Accept: accept } });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects === 4) throw new PublicArtifactError("integrity");
    url = publicURL(location, ["registry.npmjs.org", "api.github.com", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"], url);
  }
  if (!response) throw new PublicArtifactError("install-unavailable");
  if (!response.ok || !response.body) throw new PublicArtifactError("install-unavailable");
  const size = response.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > cap)) throw new PublicArtifactError("integrity");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let count = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      count += next.value.byteLength;
      if (count > cap) throw new PublicArtifactError("integrity");
      chunks.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
interface NpmMetadata { name: string; version: string; dist?: { tarball?: string; integrity?: string } }
export function parseArtifactMetadata<T>(text: string): T {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new PublicArtifactError("integrity");
    return value as T;
  } catch { throw new PublicArtifactError("integrity"); }
}
// These are public JSON documents; critical identity/URL/digest fields are checked before effects.
export async function publicArtifactJson<T>(fetcher: ArtifactFetch, url: string, signal: AbortSignal, cap: number): Promise<T> {
  try { return parseArtifactMetadata<T>((await publicArtifactBytes(fetcher, url, signal, cap, "application/json")).toString("utf8")); }
  catch (error) { if (error instanceof PublicArtifactError) throw error; throw new PublicArtifactError("integrity"); }
}
function verifySRI(data: Buffer, integrity: unknown): string {
  // Require one strong digest rather than letting a weaker alternate mask a mismatch.
  if (typeof integrity !== "string" || !/^sha(256|384|512)-[A-Za-z0-9+/]+={0,2}$/.test(integrity)) throw new PublicArtifactError("integrity");
  const [algorithm, encoded] = integrity.split("-");
  const expected = Buffer.from(encoded!, "base64");
  const actual = createHash(algorithm!).update(data).digest();
  if (expected.length !== actual.length || !timingSafeEqual(actual, expected)) throw new PublicArtifactError("integrity");
  return integrity;
}
export async function fetchExactNpmArtifact(name: string, version: string, fetcher: ArtifactFetch, signal: AbortSignal,
  limits: { metadataBytes: number; artifactBytes: number }): Promise<{ data: Buffer; integrity: string }> {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new PublicArtifactError("input");
  const metadata = await publicArtifactJson<NpmMetadata>(fetcher, `https://registry.npmjs.org/${name}/${version}`, signal, limits.metadataBytes);
  if (metadata.name !== name || metadata.version !== version) throw new PublicArtifactError("integrity");
  const tarball = publicURL(metadata.dist?.tarball, ["registry.npmjs.org"]);
  const data = await publicArtifactBytes(fetcher, tarball, signal, limits.artifactBytes);
  return { data, integrity: verifySRI(data, metadata.dist?.integrity) };
}
