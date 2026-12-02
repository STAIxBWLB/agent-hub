import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlClient } from "../src/hub/control-client.ts";
import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { realPath } from "../src/hub/project.ts";
import { buildReviewBrief, renderReviewBrief } from "../src/hub/review-brief.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { structureNotice, type StructureRules } from "../src/hub/structure-budget.ts";

const rules: StructureRules = {
  roots: ["src"], maxLines: 2, maxBytes: 1024, shared: ["src/shared.ts"],
  baseline: "structure-baseline.json", grow: "warn",
};

test("structure notice names only over-budget baseline files in the public plan", () => {
  const baseline = { sizes: { "src/large.ts": { lines: 3, bytes: 50 } }, sharedNames: [] };
  const files = [{ path: "src/large.ts", lines: 4, bytes: 80 }, { path: "src/new.ts", lines: 5, bytes: 80 }];
  const notice = structureNotice(rules, baseline, files, ["src/large.ts", "src/new.ts"]);
  expect(notice).toContain("src/large.ts: 4 lines");
  expect(notice).toContain("src/shared.ts");
  expect(notice).not.toContain("src/new.ts");
  expect(structureNotice(rules, baseline, files, [])).toBeUndefined();
  expect(structureNotice(undefined, baseline, files, ["src/large.ts"])).toBeUndefined();
  expect(structureNotice(rules, baseline, [{ ...files[0]!, lines: 2 }], ["src/large.ts"])).toBeUndefined();
});

for (const enabled of [true, false]) {
  test(`review structure delta uses filed commits and respects opt-in (${enabled})`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "ahub-structure-review-"));
    function git(...args: string[]): string {
      const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stderr: "pipe", stdout: "pipe" });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    }
    try {
      git("init", "-q", "-b", "main");
      git("config", "user.email", "fixture@example.test");
      git("config", "user.name", "Fixture");
      mkdirSync(join(cwd, "src"));
      mkdirSync(join(cwd, ".agenthub"));
      if (enabled) writeFileSync(join(cwd, ".agenthub/sdlc.toml"), '[structure]\nroots=["src"]\nmax_lines=2\nmax_bytes=1024\nshared=["src/shared.ts"]\nbaseline="structure-baseline.json"\ngrow="warn"\n');
      writeFileSync(join(cwd, rules.baseline), JSON.stringify({ sizes: { "src/large.ts": { lines: 3, bytes: 100 } }, sharedNames: [] }));
      writeFileSync(join(cwd, "src/large.ts"), "// a\n// b\n// c\n");
      writeFileSync(join(cwd, "src/shared.ts"), "export function existing() {}\n");
      git("add", ".");
      git("commit", "-qm", "Base");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      writeFileSync(join(cwd, "src/large.ts"), "// a\n// b\n// c\n// d\n");
      writeFileSync(join(cwd, "src/new.ts"), "function existing() {}\n// x\n// y\n");
      writeFileSync(join(cwd, "src/private.ts"), "function existing() {}\n// x\n// y\n");
      git("add", ".");
      git("commit", "-qm", "Head");
      const head = git("rev-parse", "HEAD");
      writeFileSync(join(cwd, "src/large.ts"), "// unrelated checkout edit\n");

      const brief = buildReviewBrief(cwd, head, { privatePath: path => path === "src/private.ts", nameable: () => true, structureRules: config => sdlcConfig(config).structure });
      if ("unavailable" in brief) throw new Error(brief.unavailable);
      const text = renderReviewBrief(brief);
      expect(text).not.toContain("src/private.ts");
      if (enabled) {
        expect(text).toContain("Structure changes:");
        expect(text).toContain("src/large.ts: 4 lines");
        expect(text).toContain("src/new.ts: 3 lines");
        expect(text).toContain("existing is already exported by src/shared.ts");
      } else {
        expect(text).not.toContain("Structure changes:");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("proposal and acceptance show the notice, while a PII proposal keeps its path hidden", async () => {
  const cwd = realPath(mkdtempSync(join(tmpdir(), "ahub-structure-plan-")));
  try {
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src/large.ts"), "// a\n// b\n// c\n");
    writeFileSync(join(cwd, rules.baseline), JSON.stringify({ sizes: { "src/large.ts": { lines: 3, bytes: 15 } }, sharedNames: [] }));
    const daemon = await startDaemon({
      cwd, stateDir: cwd, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
      config: { ...DEFAULT_CONFIG, memory: { ...DEFAULT_CONFIG.memory, enabled: false }, inference: { ...DEFAULT_CONFIG.inference, enabled: false } },
      sdlc: { ...sdlcConfig(undefined), structure: rules },
    });
    try {
      const person = await ControlClient.connect(cwd, { role: "console" });
      try {
        const propose = (title: string, owner: string) => person.request({ t: "task", op: "hub_task_propose", args: {
          title, class: "implement", owner, plan: { paths: ["src/large.ts"] },
        } });
        const publicTask = await propose("Public structure fixture", "codex");
        expect(publicTask.ok === true, String(publicTask.error ?? "")).toBe(true);
        expect(publicTask.text).toContain("src/large.ts: 3 lines");
        const id = Number(/task #(\d+)/.exec(publicTask.text)![1]);
        const accept = await person.request({ t: "task", op: "hub_task_accept", args: { id } });
        expect(accept.ok === true, String(accept.error ?? "")).toBe(true);
        expect(accept.text).toContain("src/large.ts: 3 lines");
        const privateTask = await propose("patient 900101-1234567 follow-up", "local");
        expect(privateTask.ok === true, String(privateTask.error ?? "")).toBe(true);
        expect(privateTask.text).not.toContain("src/large.ts");
        expect(privateTask.text).not.toContain("Search shared modules");
      } finally {
        person.close();
      }
    } finally {
      await daemon.stop();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
