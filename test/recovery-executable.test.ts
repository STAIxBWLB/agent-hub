import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageCurrentExecutable } from "../src/cli/recovery-package.ts";
import { inspectExecutableRuntime, preserveExecutableRuntime } from "../src/cli/recovery-executable.ts";
import { realPath } from "../src/hub/project.ts";
import { verifyProjectRuntime } from "../src/hub/project-runtime.ts";
import { readProjectRuntime, writeProjectRuntimeState } from "../src/hub/project-runtime-state.ts";

let root: string;
let source: string;
let retained: string;
const bytes = Buffer.from("executable fixture");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ahub-executable-runtime-"));
  source = join(root, "invoke");
  retained = join(root, "retained");
  writeFileSync(source, bytes, { mode: 0o751 });
  chmodSync(source, 0o751);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("publishes the exact executable and verifies an existing matching capture without replacing it", () => {
  const identity = inspectExecutableRuntime(source);
  expect(identity).toEqual({ digest: createHash("sha256").update(bytes).digest("hex"), mode: 0o751, size: bytes.length });
  expect(preserveExecutableRuntime(source, retained, identity)).toEqual(identity);
  const inode = lstatSync(retained).ino;
  expect(readFileSync(retained)).toEqual(bytes);
  expect(preserveExecutableRuntime(source, retained, identity)).toEqual(identity);
  expect(lstatSync(retained).ino).toBe(inode);
  expect(readdirSync(root).sort()).toEqual(["invoke", "retained"]);
});

test("refuses a changed capture and leaves its entry in place", () => {
  const identity = inspectExecutableRuntime(source);
  preserveExecutableRuntime(source, retained, identity);
  chmodSync(retained, 0o755);
  expect(() => preserveExecutableRuntime(source, retained, identity)).toThrow("mode, size or digest changed");
  expect(inspectExecutableRuntime(retained).mode).toBe(0o755);
});

test("refuses a symlink, directory or file without execute permission", () => {
  symlinkSync(source, retained);
  expect(() => inspectExecutableRuntime(retained)).toThrow();
  expect(() => inspectExecutableRuntime(root)).toThrow("regular executable");
  chmodSync(source, 0o600);
  expect(() => inspectExecutableRuntime(source)).toThrow("regular executable");
});

test("does not leave an executable or temporary file after a source digest mismatch", () => {
  const identity = inspectExecutableRuntime(source);
  writeFileSync(source, Buffer.alloc(bytes.length, 65));
  expect(() => preserveExecutableRuntime(source, retained, identity)).toThrow("mode, size or digest changed");
  expect(readdirSync(root)).toEqual(["invoke"]);
});

test("stages a single executable under its version and digest without creating a package tree", () => {
  const capture = stageCurrentExecutable(source, "0.1.0", root);
  const artifactDir = join(root, "releases", capture.version);
  expect(readdirSync(artifactDir)).toEqual([`executable-${capture.digest}`]);
  expect(lstatSync(capture.root).isFile()).toBe(true);
  expect(stageCurrentExecutable(source, "0.1.0", root)).toEqual(capture);
});

test("binds executable size and mode in the runtime record and refuses a later mode change", () => {
  const { root: capture, version, digest, mode, size } = stageCurrentExecutable(source, "0.1.0", root);
  const project = { id: "test", root: realPath(root), stateDir: join(realPath(root), "state") };
  const selection = { root: capture, version, digest, kind: "restart" as const, executable: { mode, size } };
  const saved = writeProjectRuntimeState(project, selection, null);
  expect(readProjectRuntime(project)).toEqual(saved);
  expect(verifyProjectRuntime(saved)).toEqual(saved);
  expect(() => writeProjectRuntimeState(project, { ...selection, executable: { mode: 0o600, size } }, null)).toThrow("runtime record is invalid");
  chmodSync(capture, 0o755);
  expect(() => verifyProjectRuntime(saved)).toThrow("recorded executable runtime is missing or changed");
});
