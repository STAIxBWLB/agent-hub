import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetRenewalView } from "../src/cli/budget-renew-guidance.ts";
import { definitionOf } from "../src/adapters/registry.ts";
import { classifyPeerCommand, cliCommandLabel, liveTestRefusal } from "../src/cli/identity.ts";

const projectId = "p_0123456789abcdef01234567";
const scope = `ahub --project ${projectId}`;
const status = { projectId, peers: { codex: { state: "idle" }, claude: { state: "idle" } } };
const input = { peer: "codex", mode: "switched", status, definition: definitionOf } as const;

test("renew keeps person-only admission and an ids-only command label", () => {
  const args = ["--json", "renew", "codex", "--switched"];
  expect(classifyPeerCommand("budget", args)).toBe("console");
  expect(liveTestRefusal("budget", args)).toBe(true);
  expect(liveTestRefusal("budget", ["resume", "codex"])).toBe(false);
  expect(cliCommandLabel("budget", args)).toBe("budget renew");
});

test("matching homes print a peer-only relaunch and never expose the wire reply", () => {
  const view = budgetRenewalView({ ...input, reply: { ok: true, account: "codex", homeComparison: "same", pending: ["codex"], secret: "/PRIVATE_HOME" } });
  expect(view.lines.join("\n")).toContain(`Then run: ${scope} codex`);
  expect(view.lines.join("\n")).not.toContain(" down");
  expect(JSON.stringify(view)).not.toContain("PRIVATE_HOME");
});

test("unknown home is a refusal with a scoped retry and no speculative restart", () => {
  const view = budgetRenewalView({ ...input, reply: { ok: false, homes: [{ peer: "codex", result: "unknown" }], error: "/PRIVATE_HOME" } });
  expect(view.homes).toEqual([{ peer: "codex", result: "unknown" }]);
  expect(view.lines.join("\n")).toContain(`${scope} budget renew codex --switched`);
  expect(view.lines.join("\n")).not.toContain(" down");
  expect(JSON.stringify(view)).not.toContain("PRIVATE_HOME");
});

for (const failAt of ["down", "up", "budget", "codex", "never"]) {
  test(`the printed different-home chain stops at ${failAt}`, () => {
    const root = mkdtempSync(join(tmpdir(), "ahub renewal "));
    try {
      const ahub = join(root, "ahub"), log = join(root, "steps");
      writeFileSync(ahub, '#!/bin/sh\nshift 2\nprintf "%s\\n" "$1" >> "$AHUB_STEPS"\n[ "$1" != "$AHUB_FAIL_AT" ]\n', { mode: 0o700 });
      const view = budgetRenewalView({ ...input, reply: { ok: false, homes: [{ peer: "codex", result: "different" }] } });
      const line = view.lines.find(text => text.startsWith("ahub --project") && text.includes(" && "));
      const steps = ["down", "up", "budget", "codex"];
      expect(line).toBe(`${scope} down && ${scope} up --no-agents --no-console && ${scope} budget renew codex --switched && ${scope} codex`);
      expect(view.lines).toContain(`claude: ${scope} claude`);
      const run = Bun.spawnSync(["/bin/sh", "-c", line!], { cwd: root, env: { PATH: `${root}:/usr/bin:/bin`, AHUB_STEPS: log, AHUB_FAIL_AT: failAt }, timeout: 2000 });
      expect(run.exitCode).toBe(failAt === "never" ? 0 : 1);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(failAt === "never" ? steps : steps.slice(0, steps.indexOf(failAt) + 1));
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 5000);
}

test("take-back guidance names the recorded source instance and leaves legacy moves for inspection", () => {
  const view = budgetRenewalView({ ...input, definition: id => id === "codex-sibling" ? definitionOf("codex") : definitionOf(id), reply: {
    ok: true, account: "codex", moved: [
      { id: 42, to: "kimi", from: "codex-sibling", role: "reviewer" },
      { id: 43, to: "claude", role: "owner" },
      { id: 44, to: "claude", from: "codex-removed", role: "owner" },
    ],
  } });
  expect(view.lines.join("\n")).toContain(`${scope} task assign 42 codex-sibling --role reviewer`);
  expect(view.lines.join("\n")).toContain(`${scope} task show 43`);
  expect(view.lines.join("\n")).not.toContain("assign 43");
  expect(view.lines.join("\n")).toContain(`${scope} task show 44`);
  expect(view.lines.join("\n")).not.toContain("assign 44");
});
