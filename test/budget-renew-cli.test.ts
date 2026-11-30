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

const runWithControlReply = (json: boolean, scenario: string, error = "", renewalPeer?: string) => {
  const fixture = `
    import { run } from "./src/cli/commands/budget.ts";
    import { createProjectAdapterCatalog } from "./src/adapters/registry.ts";
    const scenario = ${JSON.stringify(scenario)};
    const instances = { "codex-review": { kind: "codex", roles: ["reviewer"], start_mode: "headless", review_mode: "fresh" }, "codex-extra": { kind: "codex", roles: ["verifier"] } };
    const catalog = createProjectAdapterCatalog();
    const peerDefinition = id => catalog.definitionOf(id, instances);
    if (peerDefinition("codex-review")?.start.daemonPort !== "reviewer-print") throw new Error("expected a configured print reviewer");
    const requestedPeer = ${JSON.stringify(renewalPeer)};
    const peer = requestedPeer ?? (scenario.startsWith("claude-") ? "claude" : "codex");
    const args = ["renew", peer, scenario === "claude-reset" ? "--reset" : "--switched"];
    await run({
      caller: { role: "console" }, args, peerDefinition,
      outputArguments: () => args, outputOptions: () => ({ json: ${json} }),
      printOutput: rows => { for (const row of rows) console.log(row[0].text); },
      connect: async () => ({
        request: async ({ t, callerHome }) => {
          if (t === "status") {
            if (scenario === "status-timeout") return { ok: false, error: "no answer from the hub within 30 s" };
            if (scenario === "status-closed") return { ok: false, error: "hub connection closed" };
            return { t, status: ${JSON.stringify({ ...status, peers: { ...status.peers, "codex-review": { state: "busy" } } })} };
          }
          if (scenario.startsWith("status-")) { console.error("renewal sent after status failed"); return; }
          if (scenario === "renew-timeout") return { ok: false, error: "no answer from the hub within 30 s" };
          if (scenario === "renew-closed") return { ok: false, error: "hub connection closed" };
          if (scenario === "renew-rejected") throw new Error("hub request failed /PRIVATE_HOME");
          if (requestedPeer && callerHome !== (requestedPeer === "claude" ? undefined : "/fixture-quota-home")) throw new Error("incorrect home evidence");
          if (scenario === "refused") return { t, ok: false, error: ${JSON.stringify(error)} };
          if (scenario === "different") return { t, ok: false, homes: [{ peer: "codex", result: "different" }] };
          return { t, ok: true, account: peer, ...(scenario === "claude-switched" ? { softQuota: "unknown" } : {}) };
        },
        close: () => {},
      }),
    });
  `;
  const result = Bun.spawnSync([process.execPath, "--eval", fixture], {
    env: { PATH: "/usr/bin:/bin", ...(renewalPeer ? { CODEX_HOME: "/fixture-quota-home" } : {}) }, timeout: 3000,
    cwd: join(import.meta.dir, ".."),
  });
  expect(result.stderr.toString()).toBe("");
  const stdout = result.stdout.toString();
  if (!json) return { code: result.exitCode, lines: stdout.trim().split("\n") as string[] };
  const body = JSON.parse(stdout);
  expect(body.ok).toBe(result.exitCode === 0);
  return { code: result.exitCode, lines: body.lines as string[] };
};

for (const json of [false, true]) {
  for (const scenario of ["status-timeout", "status-closed", "renew-timeout", "renew-closed", "renew-rejected"]) {
    test(`renewal reports ${scenario} in ${json ? "JSON" : "text"}`, () => {
      const result = runWithControlReply(json, scenario);
      expect(result.code).toBe(1);
      expect(result.lines).toEqual(scenario.startsWith("status-")
        ? ["Quota was not renewed because the project status could not be read. Run ahub status before retrying."]
        : [`The quota renewal outcome is unknown. Check with ${scope} budget before retrying.`]);
    }, 5000);
  }
}

for (const error of [
  "only the person may renew quota; run ahub budget renew in a person terminal",
  "renew requires a peer and exactly one mode; run ahub budget renew <peer> --reset or --switched",
  "unknown peer; choose a peer shown by ahub budget",
  "this peer has no renewable quota; inspect ahub budget",
  "quota was not renewed during recovery or shutdown; retry when the hub is ready",
  "quota renewal did not finish; inspect ahub budget and retry when the hub is ready",
  "budget renewal was not saved; a task handoff may still be running. Check ahub status and retry ahub budget renew after the handoff settles",
]) {
  test(`budget renew displays the hub refusal: ${error}`, () => {
    expect(runWithControlReply(true, "refused", error)).toEqual({ code: 1, lines: [error] });
  }, 5000);
}

test("Claude switched guidance describes the soft gate and keeps the reset gate line", () => {
  const switched = runWithControlReply(true, "claude-switched");
  expect(switched.code).toBe(0);
  expect(switched.lines).toEqual([
    "claude quota renewed.",
    "Claude quota stays unknown after switching. Its soft gate is off. A hard refusal still pauses Claude, and you can supply a value with ahub budget set.",
  ]);
  expect(runWithControlReply(true, "claude-reset").lines).toEqual(["claude quota renewed. The budget gate remains active."]);
}, 8000);

test("the configured fresh reviewer has no session to reopen, and Claude launch requests no prior conversation", () => {
  const { code, lines } = runWithControlReply(true, "different");
  expect(code).toBe(1);
  expect(lines.some(line => line.includes("codex-review"))).toBe(false);
  const claude = lines.indexOf(`claude: ${scope} claude`);
  expect(claude).toBeGreaterThanOrEqual(0);
  expect(lines[claude + 1]).toBe("This Claude command does not request the earlier conversation.");
}, 5000);


for (const peer of ["codex", "codex-review", "codex-extra", "claude"]) {
  test(`renewal sends caller home evidence according to the canonical account for ${peer}`, () => {
    expect(runWithControlReply(true, "account-home", "", peer).code).toBe(0);
  }, 5000);
}
