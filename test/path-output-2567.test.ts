import { afterEach, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRoadmap } from "../src/cli/roadmap-write.ts";
import { matchesPolicy, fileOutputDecision, policyDecision } from "../src/hub/path-policy.ts";
import { realPath } from "../src/hub/project.ts";

const roots: string[] = [];
function fixture() {
  const root = realPath(mkdtempSync(join(tmpdir(), "policy-output-")));
  roots.push(root);
  mkdirSync(join(root, "docs/sub"), { recursive: true });
  writeFileSync(join(root, "docs/sub/.hidden"), "private");
  symlinkSync("sub/.hidden", join(root, "docs/alias"));
  return root;
}
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const files = { markdown: "public roadmap", json: "{}" };
const rules = { deny: [], readOnly: [], pii: ["docs/**/.*"] };

test("fixed roadmap outputs admit absent and existing plain files while references keep parent checks", () => {
  for (const pattern of ["docs/**/.*", "docs/*/.*"]) {
    const root = fixture(), pii = [pattern];
    expect(matchesPolicy(root, "docs/roadmap.md", pii, true)).toBe(true);
    expect(matchesPolicy(root, "docs/sub/fresh.md", pii, true)).toBe(pattern.includes("**"));
    for (const path of ["docs", "docs/sub", "docs/sub/.hidden", "docs/alias", "./docs/sub/../sub/.hidden"])
      expect(matchesPolicy(root, path, pii, true)).toBe(true);
    writeRoadmap(root, files, { ...rules, pii });
    expect(readFileSync(join(root, "docs/roadmap.json"), "utf8")).toBe(files.json);
    writeRoadmap(root, { ...files, markdown: "updated" }, { ...rules, pii });
    expect(readFileSync(join(root, "docs/roadmap.md"), "utf8")).toBe("updated");
  }
});

test("a file-looking directory, a link and a reverse hidden alias never become public outputs", () => {
  for (const kind of ["directory", "link", "reverse"]) {
    const root = fixture(), destination = join(root, "docs/roadmap.md");
    if (kind === "directory") mkdirSync(destination);
    else if (kind === "link") symlinkSync("sub/.hidden", destination);
    else {
      writeFileSync(destination, "private");
      symlinkSync("../roadmap.md", join(root, "docs/sub/.secret"));
    }
    expect(() => writeRoadmap(root, files, rules)).toThrow();
    expect(existsSync(join(root, "docs/roadmap.json"))).toBe(false);
    expect(readFileSync(join(root, "docs/sub/.hidden"), "utf8")).toBe("private");
    if (kind === "reverse") expect(readFileSync(destination, "utf8")).toBe("private");
  }
});

for (const name of ["roadmap.md", "roadmap.json"]) for (const kind of ["directory", "symlink", "dangling", "hardlink"]) {
  test(`#2567 preflight explains a ${kind} at ${name} before writing either output`, () => {
    const root = fixture(), docs = join(root, "docs"), target = join(docs, name);
    const other = join(docs, name === "roadmap.md" ? "roadmap.json" : "roadmap.md");
    writeFileSync(other, "original");
    if (kind === "directory") mkdirSync(target);
    else if (kind === "hardlink") linkSync(join(docs, "sub/.hidden"), target);
    else symlinkSync(kind === "dangling" ? "private-missing" : "sub/.hidden", target);
    let message = "";
    try { writeRoadmap(root, files, rules); }
    catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/was not written.*not a plain file.*inspect.*destination/i);
    expect(message).not.toMatch(/discovery|private|\.hidden|partially/);
    expect(message).not.toContain(root);
    expect(readFileSync(other, "utf8")).toBe("original");
    expect(readFileSync(join(docs, "sub/.hidden"), "utf8")).toBe("private");
  });
}

test("#2567 the preflight wrapper preserves a redacted denylist cause", () => {
  const root = fixture();
  expect(() => writeRoadmap(root, files, { ...rules, deny: ["docs/roadmap.json"] })).toThrow(/was not written.*denylist.*inspect/i);
  expect(existsSync(join(root, "docs/roadmap.md"))).toBe(false);
});

test("recheck the parent and destination after preflight and before publication", () => {
  for (const kind of ["directory", "parent", "alias", "link", "late-alias"]) {
    const root = fixture(), docs = join(root, "docs"), destination = join(docs, "roadmap.md");
    writeFileSync(destination, "before");
    let calls = 0;
    const policy = { ...rules, get pii() {
      if (++calls === (kind === "late-alias" ? 5 : 3)) {
        if (kind === "parent") { renameSync(docs, join(root, "old")); mkdirSync(docs); }
        else if (kind === "alias" || kind === "late-alias") symlinkSync("roadmap.md", join(docs, ".alias"));
        else {
          rmSync(destination);
          if (kind === "directory") mkdirSync(destination);
          else symlinkSync("sub/.hidden", destination);
        }
      }
      return rules.pii;
    } };
    expect(() => writeRoadmap(root, files, policy)).toThrow();
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(existsSync(join(docs, "roadmap.json"))).toBe(false);
    if (kind.endsWith("alias")) expect(readFileSync(destination, "utf8")).toBe("before");
    if (kind === "parent") expect(existsSync(destination)).toBe(false);
    else expect(readFileSync(join(docs, "sub/.hidden"), "utf8")).toBe("private");
  }
});

test("strict diagnostics separate a hidden match from missing evidence and exhaustion", () => {
  const root = fixture();
  const check = (file: string) => fileOutputDecision(root, file, rules.pii);
  expect(check("docs/fresh.md")).toBe("clear");
  expect(check("docs/sub/fresh.md")).toBe("clear");
  expect(policyDecision(root, "docs/fresh.md", rules.pii)).toBe("protected");
  expect(policyDecision(root, "docs/sub/.hidden/child", rules.pii)).toBe("protected");
  expect(check("docs/.name")).toBe("protected");
  expect(check("docs/alias")).not.toBe("clear");
  expect(check("docs/sub")).not.toBe("clear");
  symlinkSync("missing", join(root, "docs/broken-canary"));
  expect(check("docs/fresh.md")).toBe("discovery-unavailable");
  expect(matchesPolicy(root, "docs/fresh.md", rules.pii, false, { failClosedOnDiscoveryLimit: true })).toBe(true);
  expect(() => writeRoadmap(root, files, rules)).toThrow("discovery-unavailable");
  expect(existsSync(join(root, "docs/roadmap.md"))).toBe(false);

  const big = fixture();
  for (let i = 0; i < 4100; i++) writeFileSync(join(big, "docs/sub", String(i)), "");
  expect(fileOutputDecision(big, "docs/sub/.hidden", rules.pii)).toBe("protected");
  expect(fileOutputDecision(big, "docs/fresh.md", rules.pii)).toBe("discovery-limit");
  expect(() => writeRoadmap(big, files, rules)).toThrow("discovery-limit");
  expect(existsSync(join(big, "docs/roadmap.md"))).toBe(false);
});

test("hidden file references, parent scopes and mixed plans stay local and redacted", async () => {
  const { Board } = await import("../src/hub/board.ts");
  const { Bus } = await import("../src/hub/bus.ts");
  const { BasePeer } = await import("../src/hub/peers.ts");
  const { Tasks } = await import("../src/hub/tasks.ts");
  const { sdlcConfig } = await import("../src/hub/sdlc.ts");
  const { loadRouting } = await import("../src/hub/routing.ts");
  const { MemoryClient } = await import("../src/memory/client.ts");
  class Peer extends BasePeer { async start() { this.setState("idle"); } async stop() {} async deliver() {} }
  class Memory extends MemoryClient {
    saved = 0;
    override async save() { this.saved++; return undefined; }
  }
  const root = fixture(), bus = new Bus({ batchMs: 0 }), board = new Board(join(root, "hub.db"));
  const memory = new Memory(), notices: string[] = [];
  try {
    for (const id of ["codex", "local", "claude"]) { const peer = new Peer(id); bus.add(peer); await peer.start(); }
    const tasks = new Tasks({ board, bus, cwd: root, project: "fixture", profile: "research", routing: () => loadRouting(root),
      sdlc: { config: () => sdlcConfig({ mode: "advise" }) }, piiPaths: rules.pii, memory, notify: line => notices.push(line), wipLimit: () => 10 });
    const marker = "HIDDEN_OUTPUT_CANARY", path = "docs/sub/.hidden";
    for (const scope of [
      { refs: { paths: ["docs/fresh.md"] } }, { refs: { paths: ["docs/sub"] } }, { refs: { paths: ["docs/alias"] } },
      { plan: { paths: ["public.md", path] } }, { plan: { out_of_scope: [path] } }, { plan: { sections: [path + "#private"] } },
    ]) {
      const row = await tasks.propose("local", { title: marker, class: "draft", owner: "local", ...scope });
      expect(row.signals, JSON.stringify(scope)).toContain("pii_path");
      expect(row.owner).toBe("local");
      const view = JSON.stringify(tasks.publicView(row));
      expect(view).not.toContain(marker);
      expect(view).not.toContain("docs/");
    }
    const task = await tasks.propose("local", { title: marker, class: "draft", owner: "local", refs: { paths: [path] } });
    await tasks.done("local", task.id, marker, undefined, [{ path, format: "md" }]);
    const done = board.get(task.id)!;
    const status = await tasks.deliverableStatus(done);
    expect(status?.files[0]?.private).toBe(true);
    const shown = JSON.stringify([status, tasks.publicView(done, true), notices]);
    expect(shown).not.toContain(path);
    expect(shown).not.toContain(marker);
    expect(memory.saved).toBe(0);
  } finally { board.close(); }
});

test("strict output policy also protects the staging name and readonly aliases", () => {
  const root = fixture();
  expect(() => writeRoadmap(root, files, { ...rules, pii: ["docs/*.tmp"] })).toThrow("protected");
  expect(existsSync(join(root, "docs/roadmap.md"))).toBe(false);
  expect(() => writeRoadmap(root, files, { ...rules, readOnly: ["docs/roadmap.json"] })).toThrow("protected");
  expect(existsSync(join(root, "docs/roadmap.md"))).toBe(false);
  const hidden = ["**/.*"];
  expect(policyDecision(root, ".root/child", hidden)).toBe("protected");
  expect(policyDecision(root, "docs/sub/.name/child", hidden)).toBe("protected");
  expect(fileOutputDecision(root, "docs/sub/../.name", hidden)).not.toBe("clear");
});
