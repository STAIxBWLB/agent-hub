import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findForbiddenChains, importGraphErrors } from "../scripts/check-import-graph.ts";

const entry = "src/cli/light.ts";
const daemon = "src/hub/daemon.ts";
const consoleFile = "src/cli/console.ts";
const pair = `${entry} -> ${daemon}`;
let root: string;

function write(file: string, source: string): void {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

function scan() {
  return findForbiddenChains(root, [entry], [daemon, consoleFile]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ahub-import-graph-"));
  write(entry, 'import "./bridge.js"; void import("./console.ts");');
  write("src/cli/bridge.ts", 'import "./light.ts"; export { marker } from "../hub/daemon.ts";');
  write(daemon, "export const marker = true;");
  write(consoleFile, "export {};");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("strict check names the static chain through a re-export and ignores dynamic imports", () => {
  expect(importGraphErrors(scan())).toEqual([
    `Forbidden import: ${entry} -> src/cli/bridge.ts -> ${daemon}`,
  ]);
});

test("a new forbidden pair fails with an existing baseline", () => {
  expect(importGraphErrors(scan(), [pair])).toEqual([]);
  write(entry, 'import "./bridge.js"; import "./console.ts";');
  expect(importGraphErrors(scan(), [pair])).toEqual([
    `Forbidden import: ${entry} -> ${consoleFile}`,
  ]);
});

test("a disappeared pair fails until the baseline shrinks", () => {
  write(entry, 'void import("../hub/daemon.ts");');
  expect(importGraphErrors(scan(), [pair])).toEqual([`Remove stale import graph baseline pair: ${pair}`]);
  expect(importGraphErrors(scan(), [])).toEqual([]);
});

test("declaration-level type imports and re-exports do not load modules", () => {
  write(entry, 'import type { Marker } from "../hub/daemon.ts"; export type { Console } from "./console.ts";');
  expect(importGraphErrors(scan())).toEqual([]);
  write(entry, 'import { type Marker } from "../hub/daemon.ts"; export type { Console } from "./console.ts";');
  expect(importGraphErrors(scan())).toEqual([`Forbidden import: ${entry} -> ${daemon}`]);
});
