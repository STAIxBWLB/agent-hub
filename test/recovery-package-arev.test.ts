import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import hubPackage from "../package.json";
import { arevContractOk, arevVersionInRange } from "../src/hub/arev-range.ts";
import { packageDigest, preserveRuntimePackage } from "../src/cli/recovery-package.ts";

test("a recovery capture imports the AREV core without its CLI dependencies", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-recovery-arev-"));
  try {
    const source = join(import.meta.dir, ".."), destination = join(temp, "capture");
    const digest = packageDigest(source);
    expect(preserveRuntimePackage(source, destination, digest).digest).toBe(digest);
    const review = join(destination, "node_modules", "@staix", "agent-review");
    expect(readdirSync(review).sort()).toEqual(["package.json", "src"]);
    expect(arevVersionInRange(JSON.parse(readFileSync(join(review, "package.json"), "utf8")).version)).toBe(true);
    const probe = join(destination, "probe.ts");
    writeFileSync(probe, 'import { CORE_CONTRACT } from "@staix/agent-review/core"; console.log(CORE_CONTRACT);');
    const result = spawnSync(process.execPath, [probe], { cwd: destination, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(arevContractOk(result.stdout.trim())).toBe(true);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 20_000);

test("recovery rejects invalid AREV pins, layout and dependencies", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-recovery-arev-refusals-"));
  const source = join(temp, "source"), packages = join(source, "node_modules", "@staix");
  const manifest = join(source, "package.json"), review = join(packages, "agent-review");
  const reviewManifest = join(review, "package.json");
  const entries = ["@staix/agent-mem", "@staix/cli-output", "@staix/mcp-stdio", "@staix/agent-review/core"] as const;
  const fixture = () => {
    for (const dir of ["src", "plugins", "templates", ".claude-plugin", "node_modules/@staix"]) {
      mkdirSync(join(source, dir), { recursive: true });
    }
    for (const entry of entries) {
      const installed = dirname(dirname(fileURLToPath(import.meta.resolve(entry))));
      cpSync(installed, join(packages, entry.split("/")[1]!), { recursive: true });
    }
    writeFileSync(manifest, JSON.stringify({ name: hubPackage.name, version: hubPackage.version, dependencies: hubPackage.dependencies }));
  };
  const changeReviewManifest = (mutate: (value: Record<string, unknown>) => void) => {
    const value = JSON.parse(readFileSync(reviewManifest, "utf8"));
    mutate(value);
    writeFileSync(reviewManifest, JSON.stringify(value));
  };
  const variants: [label: string, cause: string, mutate: () => void][] = [
    ["range pin", "must use the declared floor range", () => {
      const value = JSON.parse(readFileSync(manifest, "utf8"));
      value.dependencies["@staix/agent-review"] = "^0.17.1";
      writeFileSync(manifest, JSON.stringify(value));
    }],
    ["symlinked package", "no readable, regular sibling", () => {
      const renamed = join(temp, "linked-review");
      renameSync(review, renamed);
      symlinkSync(renamed, review, "dir");
    }],
    ["symlink inside src", "src contains a symlink", () => {
      symlinkSync("core.ts", join(review, "src", "linked-core.ts"));
    }],
    ["wrong version", "name, version or core entry does not match", () => {
      changeReviewManifest(value => { value.version = "0.0.0"; });
    }],
    ["version below the floor", "name, version or core entry does not match", () => {
      changeReviewManifest(value => { value.version = "0.21.0"; });
    }],
    ["unsupported contract", "core contract .* is unsupported", () => {
      const core = join(review, "src", "core.ts");
      writeFileSync(core, readFileSync(core, "utf8").replace(/export const CORE_CONTRACT = "[^"]*"/, 'export const CORE_CONTRACT = "2.0.0"'));
    }],
    ["commented contract before the export", "core contract .* is unsupported", () => {
      const core = join(review, "src", "core.ts");
      writeFileSync(core, `// export const CORE_CONTRACT = "1.3.0";\n/* export const CORE_CONTRACT = "1.3.0"; */\n` + readFileSync(core, "utf8").replace(/export const CORE_CONTRACT = "[^"]*"/, 'export const CORE_CONTRACT = "2.0.0"'));
    }],
    ["concatenated contract initializer", "could not establish the agent-review core contract without executing", () => {
      const core = join(review, "src", "core.ts");
      writeFileSync(core, readFileSync(core, "utf8").replace(/export const CORE_CONTRACT = "([^"]*)"/, 'export const CORE_CONTRACT = "1.3" + ".0"'));
    }],
    ["initializer continued on the next line", "could not establish the agent-review core contract without executing", () => {
      const core = join(review, "src", "core.ts");
      writeFileSync(core, readFileSync(core, "utf8").replace(/export const CORE_CONTRACT = "([^"]*)";/, 'export const CORE_CONTRACT = "1.3"\n  + ".0";'));
    }],
    ["unsupported contract names a repair outside this hub", "asuite update arev ahub.*bun add -g @staix/agent-hub@", () => {
      const core = join(review, "src", "core.ts");
      writeFileSync(core, readFileSync(core, "utf8").replace(/export const CORE_CONTRACT = "[^"]*"/, 'export const CORE_CONTRACT = "2.0.0"'));
    }],
    ["extra dependency", "declares an unsupported dependency", () => {
      changeReviewManifest(value => { value.dependencies = { ...(value.dependencies as object), extra: "1.0.0" }; });
    }],
    ["missing package", "no readable, regular sibling", () => {
      rmSync(review, { recursive: true });
    }],
  ];
  try {
    fixture();
    expect(packageDigest(source, { ownDependencies: true })).toMatch(/^[a-f0-9]{64}$/);
    for (const [label, cause, mutate] of variants) {
      rmSync(source, { recursive: true });
      fixture();
      mutate();
      expect(() => packageDigest(source, { ownDependencies: true }), label).toThrow(
        new RegExp(`^AREV recovery dependency: .*${cause}.*retry$`),
      );
    }
    // An in-range release with a supported contract is accepted (#2024).
    rmSync(source, { recursive: true });
    fixture();
    changeReviewManifest(value => { value.version = "0.99.0"; });
    expect(packageDigest(source, { ownDependencies: true })).toMatch(/^[a-f0-9]{64}$/);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 20_000);
