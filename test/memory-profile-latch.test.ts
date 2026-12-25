import { afterEach, expect, test } from "bun:test";
import { aliasLogPath, appendAlias, migrate } from "@staix/agent-mem";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_PROFILE_UNAVAILABLE, openProfileMemory } from "../src/hub/memory-profile.ts";
import { realPath } from "../src/hub/project.ts";

const project = "github.com/example/latch";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

for (const cause of ["home-changed", "profile-changed", "alias-changed", "metadata-read", "metadata-stat", "store-status"]) {
  test(`binding reports only the first closed cause: ${cause}`, async () => {
    const root = realPath(mkdtempSync(join(tmpdir(), "hub-latch-")));
    roots.push(root);
    const home = join(root, "link"), target = join(root, "first"), memory = join(target, "memory");
    mkdirSync(target);
    symlinkSync(target, home);
    const notices: string[][] = [];
    const { binding, store } = openProfileMemory({ home, project, projectKey: project }, (...args) => notices.push(args));
    try {
      expect(binding.status(store).state).toBe("ready");
      if (cause === "profile-changed") {
        store.close();
        await migrate({ memoryDir: memory, mode: "apply", generation: "a".repeat(32), authorizedPerson: true, tty: true, now: Date.now });
      } else if (cause === "alias-changed") {
        appendAlias(memory, { alias: project, key: "github.com/example/new", actor: "person", machine: store.machine.id });
      } else if (cause === "metadata-read") {
        writeFileSync(join(memory, "profile.json"), "{invalid");
      } else if (cause === "store-status") {
        store.bridgeStatus = () => { throw new Error(`package failure at ${memory} for ${project}`); };
      } else {
        rmSync(home);
        const next = join(root, "next");
        mkdirSync(next);
        symlinkSync(cause === "metadata-stat" ? home : next, home);
      }
      if (cause === "metadata-stat") expect(binding.fenceStamp()).toBe("unavailable");
      else if (cause !== "store-status") expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
      const expected = { state: "unavailable", error: MEMORY_PROFILE_UNAVAILABLE, latchCause: cause };
      expect(binding.status(store)).toMatchObject(expected);
      rmSync(home);
      symlinkSync(target, home);
      if (cause === "metadata-read") rmSync(join(memory, "profile.json"));
      expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
      expect(binding.status()).toMatchObject(expected);
      expect(notices).toEqual([[MEMORY_PROFILE_UNAVAILABLE, cause]]);
    } finally { if (cause !== "profile-changed") store.close(); }
  });
}

for (const missing of [true, false]) {
  test(`a bound alias falls back to its raw key with a ${missing ? "missing" : "readable empty"} log`, () => {
    const home = realPath(mkdtempSync(join(tmpdir(), "hub-latch-alias-")));
    roots.push(home);
    const memory = join(home, "memory"), key = "github.com/example/original";
    const alias = { alias: project, key, actor: "person", machine: "fixture" };
    appendAlias(memory, alias);
    const notices: string[][] = [];
    const { binding, store } = openProfileMemory({ home, project: key, projectKey: project }, (...args) => notices.push(args));
    try {
      expect(binding.status(store).state).toBe("ready");
      if (missing) rmSync(aliasLogPath(memory));
      else writeFileSync(aliasLogPath(memory), "");
      expect(() => binding.assertCurrent()).toThrow(MEMORY_PROFILE_UNAVAILABLE);
      appendAlias(memory, alias);
      const cause = missing ? "metadata-read" : "alias-changed";
      expect(binding.status(store)).toMatchObject({ state: "unavailable", error: MEMORY_PROFILE_UNAVAILABLE, latchCause: cause });
      expect(notices).toEqual([[MEMORY_PROFILE_UNAVAILABLE, cause]]);
    } finally { store.close(); }
  });
}
