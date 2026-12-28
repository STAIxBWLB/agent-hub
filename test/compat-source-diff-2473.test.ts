import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { readSourceDiff } from "../scripts/compat-source-diff.ts";
import type { ManifestEntry, ReceiptFetch } from "../scripts/compat-receipts/types.ts";

const npm: ManifestEntry = { install: { method: "npm-exact", package: "sample" }, legs: [], autoAdmit: true, runnerOS: ["macos"], nativePlatform: "macos-arm64", receipt: "fixture" };
const release = { ...npm, install: { method: "github-release-asset-checksum", repository: "test/sample", tagTemplate: "v{version}", asset: "cli.tar.gz", checksumAsset: "SHA256SUMS" } };
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
function tar(name: string, content: string, type = "0") {
  const header = Buffer.alloc(512), block = Buffer.alloc(512);
  header.write(name); header.write("0000700\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
  header.write(Buffer.byteLength(content).toString(8).padStart(11, "0") + "\0", 124); header.fill(32, 148, 156);
  header.write(type, 156); header.write("ustar\0", 257); header.write("00", 263);
  header.write(header.reduce((sum, v) => sum + v, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  block.write(content);
  return Buffer.concat([header, block]);
}
function artifacts(next: Buffer, bad = ""): ReceiptFetch {
  const old = gzipSync(Buffer.concat([tar("package/main", "prior\n"), Buffer.alloc(1024)]));
  return async url => {
    const name = String(url), version = name.includes("1.0.0") ? "1.0.0" : "2.0.0", data = version === "1.0.0" ? old : next;
    const sha = bad === version ? "0".repeat(64) : hash(data);
    if (name.endsWith("tgz")) return new Response(data);
    if (name.startsWith("https://registry.npmjs.org/sample/")) return Response.json({ name: "sample", version,
      dist: { integrity: "sha256-" + Buffer.from(sha, "hex").toString("base64"), tarball: "https://registry.npmjs.org/sample-" + version + ".tgz" } });
    const base = "https://api.github.com/repos/test/sample/releases/";
    if (name === base + "tags/v" + version) return Response.json({ tag_name: "v" + version, assets: [
      { name: "cli.tar.gz", url: base + version + ".tgz", digest: "sha256:" + sha }, { name: "SHA256SUMS", url: base + version + ".sha" }] });
    if (name.endsWith(".sha")) return new Response(sha + "  cli.tar.gz\n");
    throw new Error("unexpected fetch");
  };
}
for (const entry of [npm, release]) {
  test("read-only comparison of " + entry.install.method + " separates diff from names and never executes the package", async () => {
    const dir = mkdtempSync(join(tmpdir(), "compat-never-run-")), marker = join(dir, "executed");
    try {
      const next = gzipSync(Buffer.concat([tar("package/main", "#!/bin/sh\ntouch " + marker + "\n# UPSTREAM_MARKER\n"),
        tar("package/package.json", JSON.stringify({ scripts: { postinstall: "touch " + marker } })),
        tar("package/<tag>`[link].js", "UPSTREAM_MARKER\n"), Buffer.alloc(1024)]));
      const meta = await readSourceDiff("sample", "1.0.0", "2.0.0", entry, true, artifacts(next));
      expect(meta.diff).toBeUndefined();
      expect(JSON.stringify(meta)).not.toMatch(/UPSTREAM_MARKER|<tag>|`|\[link\]/);
      expect(meta.comparison.files).toContain("package/main");
      expect(meta.comparison.files).toHaveLength(3);
      const full = await readSourceDiff("sample", "1.0.0", "2.0.0", entry, false, artifacts(next));
      expect(full.comparison).toEqual(meta.comparison); expect(full.diff).toContain("UPSTREAM_MARKER");
      expect(full.diff).toContain("-prior"); expect(existsSync(marker)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  for (const bad of ["1.0.0", "2.0.0"]) test(entry.install.method + " refuses bad integrity on " + bad, async () => {
    const next = gzipSync(Buffer.concat([tar("package/main", "candidate"), Buffer.alloc(1024)]));
    await expect(readSourceDiff("sample", "1.0.0", "2.0.0", entry, false, artifacts(next, bad))).rejects.toThrow();
  });
}
for (const [name, type] of [["../outside", "0"], ["package/link", "2"], ["/absolute", "0"]] as const) {
  test("read-only comparison rejects archive member " + name, async () => {
    const next = gzipSync(Buffer.concat([tar(name, "UPSTREAM_MARKER", type), Buffer.alloc(1024)]));
    await expect(readSourceDiff("sample", "1.0.0", "2.0.0", npm, true, artifacts(next))).rejects.toThrow("source comparison unavailable");
  });
}
