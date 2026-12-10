import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeOfflineText, claudeTerminalClose } from "../src/adapters/claude-connection-policy.ts";

const ROOT = join(import.meta.dir, "..");
const FIXTURES = join(ROOT, "test", "fixtures", "relay");
const note = readFileSync(join(ROOT, "docs", "specs", "relay-contract.md"), "utf8");

// The note is the contract a native relay vendors by tag, so every digest it publishes must name its own bytes.
test("every relay fixture digest in the contract note matches its file", () => {
  const rows = [...note.matchAll(/\[([^\]]+)\]\(\.\.\/\.\.\/test\/fixtures\/relay\/([^)]+)\)\s*\|\s*`([a-f0-9]{64})`/g)];
  expect(rows.length).toBeGreaterThanOrEqual(7);
  for (const [, label, file, digest] of rows) {
    expect(createHash("sha256").update(readFileSync(join(FIXTURES, file!))).digest("hex"), label).toBe(digest!);
  }
});

test("the vendored connection policy equals the texts the relay returns for the terminal close codes", () => {
  const policy = JSON.parse(readFileSync(join(FIXTURES, "connection-policy.json"), "utf8")) as {
    about: string;
    codes: Record<string, string>;
    rendered: Record<string, string>;
  };
  expect(policy.about).toContain("<peer>");
  expect(policy.about).toContain("-32000");
  const codes = Object.keys(policy.codes).sort();
  expect(codes).toEqual(["4401", "4403", "4404", "4405", "4409", "4430"]);
  expect(Object.keys(policy.rendered).sort()).toEqual(codes);
  for (const [code, text] of Object.entries(policy.codes)) {
    const reason = claudeTerminalClose(Number(code), "codex");
    expect(reason, code).toBe(text.replaceAll("<peer>", "codex"));
    expect(claudeOfflineText("codex", reason), code).toBe(policy.rendered[code]!.replaceAll("<peer>", "codex"));
  }
  expect(claudeTerminalClose(4400, "codex")).toBeUndefined();
  // 4405 is the only code whose rendered text is not its terminal reason, and its isError case.
  expect(policy.rendered["4405"]).not.toBe(policy.codes["4405"]);
  expect(policy.rendered["4405"]).toContain("start a fresh ahub claude");

  // The note's table is the same text a vendoring relay reads, so it may not drift from the fixture: the stderr reason and the rendered text (tool content and -32000 message).
  const section = note.slice(note.indexOf("## Connection policy"), note.indexOf("## Replay fixtures"));
  const rows = new Map(
    [...section.matchAll(/^\| (4\d{3}) \| (.+?) \| (.+) \|$/gm)].map(([, code, reason, content]) => [code!, { reason: reason!, content: content! }]),
  );
  expect([...rows.keys()].sort()).toEqual(codes);
  for (const [code, row] of rows) {
    expect(row.reason, code).toBe(policy.codes[code]!);
    expect(row.content, code).toBe(policy.rendered[code]!);
  }
  // The isError rule is stated once, for the person detach only, matching the relay's terminal === "detached by the person" branch.
  expect(note.match(/isError/g)?.length).toBe(1);
  expect(section).toContain("`isError` is `true` on that tool result only for 4405, the person detach");
});

test("the legacy fallback names the bundled relay, its repeated startup and the session exception", () => {
  expect(note).toContain("the arguments `run`, `<CLAUDE_PLUGIN_ROOT>/server.js`");
  expect(note).toContain("`server.js` is the bundle of this same relay, not the bridge");
  expect(note).toContain("combined startup bound six seconds");
  expect(note).toContain("a session relay, whose resolved root is empty, skips that check");
  expect(note).toContain("CLAUDE_PLUGIN_ROOT");
  expect(existsSync(join(ROOT, "plugins", "agent-hub", "server.js"))).toBe(true);
});
