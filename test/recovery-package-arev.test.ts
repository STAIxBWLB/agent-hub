import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import hubPackage from "../package.json";
import { packageDigest, preserveRuntimePackage } from "../src/cli/recovery-package.ts";

test("a recovery capture imports the AREV core without its CLI dependencies", () => {
  const temp = mkdtempSync(join(tmpdir(), "ahub-recovery-arev-"));
  try {
    const source = join(import.meta.dir, ".."), destination = join(temp, "capture");
    const digest = packageDigest(source);
    expect(preserveRuntimePackage(source, destination, digest).digest).toBe(digest);
    const review = join(destination, "node_modules", "@staix", "agent-review");
    expect(readdirSync(review).sort()).toEqual(["package.json", "src"]);
    expect(JSON.parse(readFileSync(join(review, "package.json"), "utf8"))).toMatchObject({ version: "0.37.0", coreContract: "4.3.0" });
    const probe = join(destination, "probe.ts");
    writeFileSync(probe, 'import { CORE_CONTRACT } from "@staix/agent-review/core"; console.log(CORE_CONTRACT);');
    const result = spawnSync(process.execPath, [probe], { cwd: destination, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("4.3.0");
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
    ["caret pin", "must declare a floor range", () => {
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
    ["extra dependency", "declares an unsupported dependency", () => {
      changeReviewManifest(value => { value.dependencies = { ...(value.dependencies as object), extra: "1.0.0" }; });
    }],
    ["version below the floor", "name, version or core entry does not match", () => {
      changeReviewManifest(value => { value.version = "0.36.9"; });
    }],
    ["missing core contract", "core contract is missing, malformed or unsupported", () => {
      changeReviewManifest(value => { delete value.coreContract; });
    }],
    ["malformed core contract", "core contract is missing, malformed or unsupported", () => {
      changeReviewManifest(value => { value.coreContract = "two"; });
    }],
    ["unsupported contract", "core contract is missing, malformed or unsupported", () => {
      changeReviewManifest(value => { value.coreContract = "5.0.0"; });
    }],
    ["exact pin at a metadata release without a contract", "core contract is missing, malformed or unsupported", () => {
      const value = JSON.parse(readFileSync(manifest, "utf8"));
      value.dependencies["@staix/agent-review"] = "0.25.0";
      writeFileSync(manifest, JSON.stringify(value));
      changeReviewManifest(installed => { installed.version = "0.25.0"; delete installed.coreContract; });
    }],
    ["missing package", "no readable, regular sibling", () => {
      rmSync(review, { recursive: true });
    }],
  ];
  try {
    fixture();
    expect(packageDigest(source, { ownDependencies: true })).toMatch(/^[a-f0-9]{64}$/);
    // #2024: an installed release inside the declared range with a supported contract is accepted.
    for (const [version, coreContract] of [["0.37.0", "2.0.0"], ["0.38.0", "3.0.0"]]) {
      rmSync(source, { recursive: true });
      fixture();
      changeReviewManifest(value => { value.version = version; value.coreContract = coreContract; });
      expect(packageDigest(source, { ownDependencies: true }), version).toMatch(/^[a-f0-9]{64}$/);
    }
    // #2315: the contract major decides, never the version number, so the same in-range release reporting major 4 is accepted.
    rmSync(source, { recursive: true });
    fixture();
    changeReviewManifest(value => { value.coreContract = "4.0.0"; });
    expect(packageDigest(source, { ownDependencies: true })).toMatch(/^[a-f0-9]{64}$/);
    // #2024: a legacy exact pin predates `coreContract`; it is reviewed as one exact version and stays accepted.
    rmSync(source, { recursive: true });
    fixture();
    const legacy = JSON.parse(readFileSync(manifest, "utf8"));
    legacy.dependencies["@staix/agent-review"] = "0.24.0";
    writeFileSync(manifest, JSON.stringify(legacy));
    changeReviewManifest(value => { value.version = "0.24.0"; delete value.coreContract; });
    expect(packageDigest(source, { ownDependencies: true })).toMatch(/^[a-f0-9]{64}$/);
    for (const [label, cause, mutate] of variants) {
      rmSync(source, { recursive: true });
      fixture();
      mutate();
      expect(() => packageDigest(source, { ownDependencies: true }), label).toThrow(
        new RegExp(`^AREV recovery dependency: .*${cause}.*retry$`),
      );
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}, 20_000);
