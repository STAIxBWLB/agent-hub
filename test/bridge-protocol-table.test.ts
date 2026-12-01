import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const checker = "scripts/bridge-protocol-table.ts";
const table = "src/hub/protocol-window.ts";
const doc = "docs/operations.md";
const goodMarkers = "<!-- BRIDGE_PROTOCOL_RELEASES:BEGIN -->\nreplace me\n<!-- BRIDGE_PROTOCOL_RELEASES:END -->\n";
const scenarios = [
  { label: "wrong tag", version: "0.51.1", cause: "wrong bridge release tag", repairFile: table },
  { label: "wrong protocol", protocol: 16, cause: "wrong bridge protocol", repairFile: table },
  { label: "a new protocol", protocol: 18, cause: "Add a new protocol row", repairFile: table, extra: "the previous row stays frozen" },
  { label: "a stale generated block", cause: "generated bridge protocol block is stale", repairFile: doc },
  { label: "a missing table", omitTable: true, cause: "bridge protocol table is missing", repairFile: table },
  { label: "missing markers", docText: "no markers\n", cause: "bridge protocol table markers are missing", repairFile: doc },
] as const;

for (const scenario of scenarios) test(`bridge protocol check explains ${scenario.label} and names the repair`, () => {
  const root = mkdtempSync(join(tmpdir(), "bridge-protocol-table-"));
  try {
    for (const path of ["scripts", "src/hub", "docs"]) mkdirSync(join(root, path), { recursive: true });
    for (const file of [checker, "src/version.ts"]) copyFileSync(join(import.meta.dir, "..", file), join(root, file));
    if (!("omitTable" in scenario)) {
      const source = readFileSync(join(import.meta.dir, "..", table), "utf8");
      // Fix the fixture's publication history independently of the repository's next release.
      writeFileSync(join(root, table), source.replace(
        /export const BRIDGE_PROTOCOL_RELEASES = \[[\s\S]*?\] as const;/,
        'export const BRIDGE_PROTOCOL_RELEASES = [[16, "v0.25.0", "2026-11-01", "v0.25.0", "2026-11-01"], [17, "v0.26.0", "2026-11-01", "v0.51.0", "2026-11-30"]] as const;',
      ));
    }
    const version = "version" in scenario ? scenario.version : "0.51.0";
    const protocol = "protocol" in scenario ? scenario.protocol : 17;
    writeFileSync(join(root, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(root, "src/hub/control-client.ts"), `export const PROTOCOL = ${protocol}; export const PROTOCOL_MIN = 16;\n`);
    writeFileSync(join(root, doc), "docText" in scenario ? scenario.docText : goodMarkers);
    const run = (mode: "--check" | "--write") => Bun.spawnSync([process.execPath, checker, mode], { cwd: root, timeout: 2000 });
    const rejected = run("--check");
    const error = rejected.stderr.toString();
    expect(rejected.exitCode).toBe(1);
    expect(error).toContain(scenario.cause);
    expect(error).toContain(scenario.repairFile);
    expect(error).toContain(`expected tag from package.json is v${version}`);
    expect(error).toContain("planned UTC publication date");
    expect(error).toContain("bun scripts/bridge-protocol-table.ts --write");
    if ("extra" in scenario) expect(error).toContain(scenario.extra);
    if (scenario.label === "a stale generated block") {
      expect(readFileSync(join(root, doc), "utf8")).toBe(goodMarkers);
      expect(run("--write").exitCode).toBe(0);
      expect(run("--check").exitCode).toBe(0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 8000);

test("the checked-in bridge protocol table matches the repository release and documentation", () => {
  const result = Bun.spawnSync([process.execPath, checker, "--check"], {
    cwd: join(import.meta.dir, ".."), timeout: 5000, stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
}, 8000);
