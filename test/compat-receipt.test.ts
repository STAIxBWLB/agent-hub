import { COMPAT } from "../src/adapters/compat.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { runCompatReceipt } from "../scripts/compat-receipt.ts";
import { runBoundedReceiptCommand } from "../scripts/compat-receipts/runner.ts";
import { ReceiptError } from "../scripts/compat-receipts/types.ts";
import type { CommandResult, InstalledArtifact, ManifestEntry, ProofResults, ReceiptContext, ReceiptPorts, ReceiptSummary } from "../scripts/compat-receipts/types.ts";

const roots: string[] = [], cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const finish of cleanup.splice(0).reverse()) await finish();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const nativeLeg = "native-identity", modelLeg = "model-backed-hub-call", cleanupLeg = "isolated-home-cleanup", version = "9.8.7";
function live(pid: number): boolean {
  const ps = Bun.which("ps", { PATH: "/usr/bin:/bin" });
  if (!ps) throw new Error("fixture process observation unavailable");
  const result = Bun.spawnSync([ps, "-p", String(pid), "-o", "stat="], { env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" }, stdin: "ignore" });
  if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error("fixture process table could not confirm stopped state");
  return result.stdout.toString().trim().split(/\s+/).filter(Boolean).some(state => !state.startsWith("Z"));
}
function fixtureEntry(withModel = false): ManifestEntry {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  const pi = manifest.entries.pi!, identity = pi.legs.find(leg => leg.id === nativeLeg)!, cleanup = pi.legs.find(leg => leg.id === cleanupLeg)!;
  return { ...pi, install: { ...pi.install }, autoAdmit: true, legs: [identity, cleanup, ...(withModel ? [{ id: modelLeg, label: "Person-authorized model-backed hub call", category: "account-or-model", runnerOS: ["macos"], requiredForAdmission: true }] : [])] };
}
interface Observation { role: string; mode: string; leg: string; pid: number; cwd: string; homes: Record<string, string>; sensitiveKeys: string[]; parentCanarySeen: boolean }
function fixture(mode: "pass" | "fail" | "hang" | "detach-normal" = "pass", withModel = false) {
  const root = mkdtempSync(join(tmpdir(), "ahub-compat-receipt-")); roots.push(root);
  const out = join(root, "out"), observed = join(root, "observed.jsonl"), entry = fixtureEntry(withModel);
  const contexts: ReceiptContext[] = [], requestedLegs: string[][] = [], artifacts: InstalledArtifact[] = [], commands: CommandResult[] = [];
  const knownPids = (): number[] => existsSync(`${observed}.children.json`)
    ? Object.values(JSON.parse(readFileSync(`${observed}.children.json`, "utf8")) as { leader: number; descendant: number })
    : observations().map(row => row.pid);
  const ports: ReceiptPorts = { disposable: true, entry, platform: "darwin", architecture: "arm64", limits: { totalMs: 10_000, installMs: 2000, legMs: 3000, groupMs: 3000 },
    run: async (argv, options) => {
      const result = await runBoundedReceiptCommand(argv, options);
      const controlled = ["pass", "fail", "hang"].includes(mode);
      // Trusted fake-host attestation only: these authored modes cannot detach,
      // and every process they create is enumerated and observed stopped.
      const proven = controlled && !result.survivorDetected && result.ownedStopConfirmed && knownPids().length > 0 && knownPids().every(pid => !live(pid));
      const final = proven ? { ...result, processCleanup: "proven" as const, processCleanupReason: "controlled fixture modes have no detach path; every enumerated process stopped" } : result;
      commands.push(final); return final;
    },
    install: async context => {
      if (!basename(context.root).startsWith("ahub-compat-receipt-") || !within(context.root, context.prefix)) throw new Error("unsafe fixture install context");
      contexts.push(context);
      const packageRoot = join(context.prefix, "node_modules/fixture-agent"); mkdirSync(packageRoot, { recursive: true });
      const cli = join(packageRoot, "cli.ts"), code = readFileSync(join(import.meta.dir, "fakes/compat-receipt.ts")); writeFileSync(cli, code);
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "fixture-agent", version: context.version }));
      const artifact = { method: "npm-exact", integrity: `sha512-${createHash("sha512").update(code).digest("base64")}`, packageRoot, command: [process.execPath, cli] };
      artifacts.push(artifact); return artifact;
    },
    proofs: async context => {
      requestedLegs.push(context.entry.legs.map(leg => leg.id));
      const results: ProofResults = {};
      for (const leg of context.entry.legs) {
        if (leg.id === cleanupLeg) { results[leg.id] = { status: "pass", cause: "ok" }; continue; }
        const selected = leg.category === "account-or-model" ? "model" : mode;
        const result = await context.run([...context.artifact.command, selected, observed, leg.id], { cwd: context.cwd, env: context.env, signal: context.signal,
          timeoutMs: context.limits.legMs, maxBytes: context.limits.outputBytes });
        if (result.timedOut || context.signal.aborted) { results[leg.id] = { status: "fail", cause: "timeout" }; continue; }
        const parsed = JSON.parse(result.stdout) as { schemaVersion: number; legs: ProofResults };
        if (parsed.schemaVersion !== 1 || !parsed.legs[leg.id]) throw new Error("fixture proof response is invalid");
        results[leg.id] = parsed.legs[leg.id]!;
      }
      // A producer's optimistic result can never override the manifest's model boundary.
      if (withModel) results[modelLeg] = { status: "pass", cause: "ok" };
      return results;
    },
  };
  const observations = (): Observation[] => existsSync(observed) ? readFileSync(observed, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const run = () => runCompatReceipt({ id: "pi", version, out, disposableRunner: true }, ports);
  cleanup.push(async () => {
    writeFileSync(`${observed}.stop`, "fixture-owned stop request");
    const end = performance.now() + 7000;
    while (knownPids().some(live) && performance.now() < end) await Bun.sleep(20);
    if (knownPids().some(live)) throw new Error("fixture helper is still live; its workspace was retained without signalling an unknown PID");
    for (const context of contexts) if (existsSync(context.root)) rmSync(context.root, { recursive: true, force: true });
  });
  return { root, out, observed, entry, contexts, requestedLegs, artifacts, commands, ports, observations, run };
}
function output(summary: ReceiptSummary, out: string) {
  expect(readdirSync(out).sort()).toEqual(["receipt.md", "summary.json"]);
  const json = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
  expect(json).toEqual(summary);
  expect(json).not.toHaveProperty("cleanupConfirmed");
  expect(json.containment).toBe("disposable-runner-lifetime");
  const markdown = readFileSync(join(out, "receipt.md"), "utf8");
  expect(markdown).toContain(summary.id); expect(markdown).toContain(summary.version);
  expect(markdown).not.toContain("Cleanup confirmed: true");
  expect(markdown).not.toContain("PARENT_RECEIPT_CANARY"); expect(JSON.stringify(json)).not.toContain("PARENT_RECEIPT_CANARY");
  return { json, markdown };
}
function within(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate);
  return isAbsolute(candidate) && suffix !== ".." && !suffix.startsWith("../") && !isAbsolute(suffix);
}
const parentKeys = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_BASE_URL", "ANTHROPIC_BASE_URL", "PI_MODEL", "QWEN_HOME", "KIMI_CODE_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"] as const;

test("a fake receipt pass writes both bound artifacts after private-home child proof and cleanup", async () => {
  const f = fixture(), original = Object.fromEntries(parentKeys.map(key => [key, process.env[key]]));
  const canaries = Object.fromEntries(parentKeys.map(key => [key, `PARENT_RECEIPT_CANARY_${key}`]));
  try {
    for (const key of parentKeys) process.env[key] = canaries[key];
    const summary = await f.run(), context = f.contexts[0]!;
    expect(summary).toMatchObject({ schemaVersion: 1, id: "pi", version, runnerOS: "macos", architecture: "arm64", eligible: true, outcome: "pass", ownedStopConfirmed: true, processCleanup: "proven", containment: "disposable-runner-lifetime",
      installation: { status: "pass" }, artifact: { method: "npm-exact", integrity: f.artifacts[0]!.integrity } });
    expect(summary.legs).toContainEqual(expect.objectContaining({ id: nativeLeg, status: "pass", cause: "ok", requiredForAdmission: true }));
    const observed = f.observations(); expect(observed).toHaveLength(1);
    expect(observed[0]!.cwd).toBe(context.cwd); expect(observed[0]!.homes.HOME).toBe(context.home);
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR"]) {
      expect(typeof observed[0]!.homes[key]).toBe("string"); expect(within(context.root, observed[0]!.homes[key]!)).toBe(true);
    }
    expect(observed[0]!.sensitiveKeys).toEqual([]); expect(observed[0]!.parentCanarySeen).toBe(false);
    for (const candidate of Object.values(observed[0]!.homes)) expect(within(context.root, candidate)).toBe(true);
    expect(existsSync(context.root)).toBe(false);
    output(summary, f.out);
    expect(Object.fromEntries(parentKeys.map(key => [key, process.env[key]]))).toEqual(canaries);
  } finally { for (const key of parentKeys) { if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key]; } }
  expect(Object.fromEntries(parentKeys.map(key => [key, process.env[key]]))).toEqual(original);
});

test("an actual failing fake proof produces a non-eligible failure receipt and no PR artifact", async () => {
  const f = fixture("fail"), summary = await f.run();
  expect(summary).toMatchObject({ eligible: false, outcome: "fail", ownedStopConfirmed: true, processCleanup: "proven", containment: "disposable-runner-lifetime", installation: { status: "pass" } });
  const failed = summary.legs.find(leg => leg.id === nativeLeg)!;
  expect(failed).toMatchObject({ status: "fail", cause: "proof-failed" }); expect(failed.reason.length).toBeGreaterThan(0); expect(failed.nextStep.length).toBeGreaterThan(0);
  const written = output(summary, f.out);
  expect(JSON.stringify(written)).not.toContain("UNTRUSTED_NATIVE_FAILURE_CANARY");
  expect(f.observations().map(row => row.leg)).toEqual([nativeLeg]); expect(existsSync(f.contexts[0]!.root)).toBe(false);
});

test("required model legs remain not-run before dispatch even if a fake producer claims pass", async () => {
  const f = fixture("pass", true), summary = await f.run();
  expect(summary.eligible).toBe(false);
  expect(summary.legs.find(leg => leg.id === modelLeg)).toMatchObject({ status: "not-run", cause: "model-required", requiredForAdmission: true });
  expect(f.requestedLegs).toHaveLength(1);
  expect(f.requestedLegs[0]).toContain(nativeLeg); expect(f.requestedLegs[0]).not.toContain(modelLeg);
  expect(f.observations().map(row => row.leg)).toEqual([nativeLeg]); expect(existsSync(`${f.observed}.model-executed`)).toBe(false);
  output(summary, f.out);
});

for (const bound of ["leg", "total"] as const) test(`the ${bound} deadline settles owned fake descendants before private workspace cleanup`, async () => {
  const f = fixture("hang");
  f.ports.limits = { totalMs: bound === "total" ? 2000 : 30_000, legMs: bound === "leg" ? 2000 : 6000, groupMs: bound === "leg" ? 2000 : 6000, installMs: 1000 };
  const started = Date.now(), summary = await f.run(), elapsed = Date.now() - started;
  if (bound === "leg") expect(elapsed).toBeLessThan(15_000);                    // the 2 s group limit expired, with room for teardown: the 30 s total budget would take longer than this bound
  expect(summary.eligible).toBe(false); expect(summary.outcome).toBe("fail"); expect(summary.ownedStopConfirmed).toBe(true); expect(summary.processCleanup).toBe("proven");
  expect(summary.legs.find(leg => leg.id === nativeLeg)).toMatchObject({ status: "fail", cause: "timeout" });
  expect(existsSync(`${f.observed}.children.json`)).toBe(true);
  const child = JSON.parse(readFileSync(`${f.observed}.children.json`, "utf8")) as { leader: number; descendant: number };
  expect(child.leader).not.toBe(child.descendant);
  for (const pid of [child.leader, child.descendant]) expect(live(pid)).toBe(false);
  expect(existsSync(f.contexts[0]!.root)).toBe(false);
  output(summary, f.out);
}, 20_000);

test("an unsupported native platform never dispatches the fake native leg", async () => {
  const f = fixture(); f.ports.platform = "linux"; f.ports.architecture = "x64";
  const summary = await f.run();
  expect(summary.eligible).toBe(false); expect(summary.legs.find(leg => leg.id === nativeLeg)).toMatchObject({ status: "not-run", cause: "platform" });
  expect(f.observations()).toEqual([]); output(summary, f.out);
});

test("invalid identifiers and non-exact versions refuse before fake installation or output", async () => {
  for (const input of [{ id: "not-a-compat-id", version }, { id: "pi", version: "latest" }, { id: "pi", version: "^1.2.3" }]) {
    const f = fixture();
    await expect(runCompatReceipt({ ...input, out: f.out, disposableRunner: true }, f.ports)).rejects.toThrow();
    expect(f.contexts).toEqual([]); expect(existsSync(f.out)).toBe(false);
  }
});

test("a symlink output directory is refused without changing its existing target", async () => {
  const f = fixture(), target = join(f.root, "person-owned"), sentinel = join(target, "keep.txt");
  mkdirSync(target); writeFileSync(sentinel, "untouched"); symlinkSync(target, f.out);
  await expect(f.run()).rejects.toThrow();
  expect(f.contexts).toEqual([]); expect(lstatSync(f.out).isSymbolicLink()).toBe(true);
  expect(readdirSync(target)).toEqual(["keep.txt"]); expect(readFileSync(sentinel, "utf8")).toBe("untouched");
});

test("an inconsistent optimistic producer result cannot make a receipt eligible", async () => {
  const f = fixture();
  f.ports.proofs = async () => ({ [nativeLeg]: { status: "pass", cause: "timeout" } });
  const summary = await f.run();
  expect(summary.eligible).toBe(false);
  expect(summary.outcome).toBe("fail");
  expect(summary.legs.find(leg => leg.id === nativeLeg)).toMatchObject({ status: "fail", cause: "proof-failed" });
  output(summary, f.out);
});


test("the disposable-runner declaration is mandatory even for a trusted fake host", async () => {
  const f = fixture();
  const input = { id: "pi", version, out: f.out } as Parameters<typeof runCompatReceipt>[0];
  await expect(runCompatReceipt(input, f.ports)).rejects.toMatchObject({ causeCode: "disposable-required" });
  expect(f.contexts).toEqual([]); expect(f.commands).toEqual([]); expect(existsSync(f.out)).toBe(false);
});

test("a local Mac cannot use the disposable flag without trusted disposable containment", async () => {
  const f = fixture(); f.ports.disposable = false;
  await expect(f.run()).rejects.toMatchObject({ causeCode: "disposable-required" });
  expect(f.contexts).toEqual([]); expect(f.commands).toEqual([]); expect(existsSync(f.out)).toBe(false);
});

test("normal leader exit and an empty old PGID never prove a detached helper's lifetime cleanup", async () => {
  const f = fixture("detach-normal");
  f.ports.limits = { totalMs: 15_000, legMs: 8000, groupMs: 8000, installMs: 2000 };
  const summary = await f.run();
  expect(summary.processCleanup).toBe("unproven");
  expect(summary.processCleanupReason.length).toBeGreaterThan(0);
  expect(summary.containment).toBe("disposable-runner-lifetime");
  expect(f.commands).toHaveLength(1);
  const command = f.commands[0]!;
  expect(command.exitCode).toBe(0); expect(command.timedOut).toBe(false);
  expect(command.processCleanup).toBe("unproven"); expect(command).not.toHaveProperty("cleanup");
  const child = JSON.parse(readFileSync(`${f.observed}.children.json`, "utf8")) as { leader: number; descendant: number };
  const helper = JSON.parse(readFileSync(`${f.observed}.detached-ready.json`, "utf8")) as { pid: number; pgid: number };
  expect(helper.pid).toBe(child.descendant); expect(helper.pgid).toBe(helper.pid); expect(helper.pgid).not.toBe(child.leader);
  expect(live(child.leader)).toBe(false); expect(live(child.descendant)).toBe(true);
  const isolation = summary.legs.find(leg => leg.id === cleanupLeg)!;
  if (command.survivorDetected) {
    expect(summary.eligible).toBe(false);
    expect(summary.outcome).toBe("fail"); expect(isolation).toMatchObject({ status: "fail", cause: "cleanup" });
  } else {
    expect(summary.eligible).toBe(true); expect(summary.outcome).toBe("pass");
    expect(isolation).toMatchObject({ status: "pass", cause: "ok" });
  }
  expect(existsSync(f.contexts[0]!.root)).toBe(true);
  output(summary, f.out);
  // The fixture helper exits itself on its stop file or bounded deadline. Teardown
  // observes that exit before deleting only this fixture's retained workspace.
  writeFileSync(`${f.observed}.stop`, "fixture-owned stop request");
}, 20_000);

/** #2466: a claude-implementer entry with two proof groups, for the group limit, the kept results and the install cause. */
function groupedEntry(): ManifestEntry {
  const leg = (id: string) => ({ id, label: id, category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true });
  return { ...fixtureEntry(), legs: [leg("write-allow"), leg("write-deny"), leg("wrapper-cwd")] };
}
async function groupedRun(proofs: ReceiptPorts["proofs"], overrides: Partial<ReceiptPorts> = {}) {
  const f = fixture();
  const ports: ReceiptPorts = { ...f.ports, entry: groupedEntry(), limits: { totalMs: 9000, installMs: 2000, legMs: 1000, groupMs: 1000 }, proofs, ...overrides };
  return { f, summary: await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports) };
}
const stall = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));

test("#2466 AC1 a slow proof group times out alone and the fast group keeps its results", async () => {
  const seen: (string | undefined)[] = [];
  const { summary } = await groupedRun(async context => {
    seen.push(context.group);
    if (context.group === "wrapper") await stall(context.signal);
    return Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "pass" as const, cause: "ok" as const }]));
  });
  expect(seen.sort()).toEqual(["wrapper", "write"]);
  const byId = Object.fromEntries(summary.legs.map(leg => [leg.id, leg]));
  expect(byId["write-allow"]).toMatchObject({ status: "pass", cause: "ok" }); expect(byId["write-deny"]).toMatchObject({ status: "pass", cause: "ok" });
  expect(byId["wrapper-cwd"]).toMatchObject({ status: "fail", cause: "timeout", diagnostic: { phase: "worker", errorClass: "timeout" } });
  expect(summary.outcome).toBe("fail"); expect(summary.eligible).toBe(false);          // a partial receipt stays ineligible
});

test("#2466 AC2 a failed install puts its cause on every leg it prevented, and producer-not-committed stays for a leg no producer answered", async () => {
  const failed = await groupedRun(async () => ({}), { install: async () => { throw new ReceiptError("integrity"); } });
  expect(failed.summary.installation).toMatchObject({ status: "fail", cause: "integrity" });
  for (const leg of failed.summary.legs) expect(leg).toMatchObject({ status: "fail", cause: "integrity", diagnostic: { phase: "install", errorClass: "install-failed" } });
  expect(failed.summary.legs.some(leg => leg.cause === "producer-not-committed")).toBe(false);
  const unanswered = await groupedRun(async context => context.group === "write" ? { "write-allow": { status: "pass" as const, cause: "ok" as const } } as ProofResults : {} as ProofResults);
  const byId = Object.fromEntries(unanswered.summary.legs.map(leg => [leg.id, leg]));
  expect(byId["write-allow"]!.cause).toBe("ok"); expect(byId["write-deny"]!.cause).toBe("producer-not-committed"); expect(byId["wrapper-cwd"]!.cause).toBe("producer-not-committed");
});

test("#2466 AC3 a fixture CLI that prints a marker, a path and a token reaches neither the receipt nor its diagnostic", async () => {
  const marker = "UNTRUSTED_CLI_MARKER_2466", token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789", secretPath = "/Users/victim/.ssh/id_rsa";
  const f = fixture();
  const ports: ReceiptPorts = { ...f.ports, entry: groupedEntry(), limits: { totalMs: 9000, installMs: 2000, legMs: 2000, groupMs: 2000 },
    proofs: async context => {
      const run = await context.run([process.execPath, "-e", `console.log(${JSON.stringify(`${marker} ${token} ${secretPath}`)}); console.error(${JSON.stringify(marker)}); process.exit(7)`],
        { cwd: context.cwd, env: context.env, signal: context.signal, timeoutMs: 1500, maxBytes: context.limits.outputBytes });
      // A proof maps what happened onto closed codes; the printed text is not carried.
      return Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail" as const, cause: "proof-failed" as const,
        diagnostic: { phase: "producer" as const, errorClass: "exit-nonzero" as const, ...(run.exitCode === 7 ? { exitCode: 7 } : {}), assertion: leg.id } }]));
    } };
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports);
  expect(summary.legs[0]).toMatchObject({ status: "fail", diagnostic: { phase: "producer", errorClass: "exit-nonzero", exitCode: 7, assertion: "write-allow" } });
  const written = readFileSync(join(f.out, "summary.json"), "utf8") + readFileSync(join(f.out, "receipt.md"), "utf8");
  for (const secret of [marker, token, secretPath]) expect(written).not.toContain(secret);
  expect(written).toContain("producer / exit-nonzero / exit 7 / write-allow");
});

test("#2466 a proof that returns a free-text or unknown diagnostic fails its group instead of carrying the text", async () => {
  for (const diagnostic of [{ phase: "producer", errorClass: "UNTRUSTED_TEXT" }, { phase: "producer", errorClass: "timeout", assertion: "not-a-leg" }, { phase: "producer", errorClass: "timeout", exitCode: 300 }]) {
    const { f, summary } = await groupedRun(async context => Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail" as const, cause: "proof-failed" as const, diagnostic: diagnostic as never }])));
    for (const leg of summary.legs) expect(leg).toMatchObject({ status: "fail", cause: "proof-failed", diagnostic: { phase: "worker", errorClass: "proof-error" } });
    expect(readFileSync(join(f.out, "summary.json"), "utf8")).not.toContain("UNTRUSTED_TEXT");
  }
});

test("#2466 groups run one at a time when they fit and at most two at a time when they do not", async () => {
  const { planProofGroups } = await import("../scripts/compat-receipt.ts");
  const limits = { totalMs: 15 * 60_000, installMs: 180_000, legMs: 120_000, groupMs: 300_000, outputBytes: 1, artifactBytes: 1, expandedBytes: 1, archiveEntries: 1 };
  expect(planProofGroups("claude-implementer", 2, limits, 12 * 60_000)).toEqual({ parallel: 1, groupMs: 300_000 });
  expect(planProofGroups("claude-implementer", 4, limits, 12 * 60_000)).toEqual({ parallel: 2, groupMs: 300_000 });
  expect(planProofGroups("claude-implementer", 4, limits, 6 * 60_000)).toEqual({ parallel: 2, groupMs: 180_000 });
  expect(planProofGroups("pi", 4, limits, 6 * 60_000)).toEqual({ parallel: 1, groupMs: 90_000 });   // only Claude's groups may overlap
});

test("#2466 a group that leaves an owned process behind stops later groups from starting", async () => {
  const started: string[] = [];
  const { summary } = await groupedRun(async context => {
    started.push(context.group!);
    const run = await context.run([process.execPath, "-e", "setTimeout(()=>{},50)"], { cwd: context.cwd, env: context.env, signal: context.signal, timeoutMs: 1000 });
    expect(run.exitCode).toBe(0);
    return Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail" as const, cause: "cleanup" as const }]));
  });
  expect(started).toHaveLength(1);
  expect(summary.legs.filter(leg => leg.status === "not-run").every(leg => leg.cause === "cancelled")).toBe(true);
});

test("#2466 the next group does not start until a timed-out group's proof has finished tearing down", async () => {
  const events: string[] = [];
  const { summary } = await groupedRun(async context => {
    events.push(`start:${context.group}`);
    if (context.group === "write") {
      await stall(context.signal).catch(async () => { await Bun.sleep(300); events.push("write-torn-down"); throw new ReceiptError("timeout"); });
    }
    return Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "pass" as const, cause: "ok" as const }]));
  });
  expect(events).toEqual(["start:write", "write-torn-down", "start:wrapper"]);          // the second wave begins after the first group's teardown, not at its deadline
  expect(summary.legs.find(leg => leg.id === "write-allow")).toMatchObject({ status: "fail", cause: "timeout" });
  expect(summary.legs.find(leg => leg.id === "wrapper-cwd")).toMatchObject({ status: "pass", cause: "ok" });
});

test("#2466 a command that finishes while a sibling still runs under the same run root does not report the sibling as its survivor", async () => {
  const root = mkdtempSync(join(tmpdir(), "ahub-compat-receipt-")); roots.push(root);
  const home = join(root, "hub-home"); mkdirSync(home);
  const options = { cwd: root, env: { PATH: process.env.PATH, HOME: home, AGENTHUB_HOME: home } as NodeJS.ProcessEnv, signal: new AbortController().signal, timeoutMs: 8000 };
  // Both command lines name the run root, as the real group producers do; the long one is still alive when the short one finishes.
  const long = runBoundedReceiptCommand([process.execPath, "-e", "setTimeout(() => {}, 1500)", `${root}/long-group`], { ...options, ownedMarker: `${root}/long-group` });
  await Bun.sleep(200);
  const short = await runBoundedReceiptCommand([process.execPath, "-e", "0", `${root}/short-group`], { ...options, ownedMarker: `${root}/short-group` });
  expect(short).toMatchObject({ exitCode: 0, survivorDetected: false, ownedStopConfirmed: true });
  expect(await long).toMatchObject({ exitCode: 0, survivorDetected: false, ownedStopConfirmed: true });
});

test("#2466 a Claude entry with one runnable group still names that group, so only its producer runs", async () => {
  const seen: (string | undefined)[] = [];
  const f = fixture();
  const leg = (id: string) => ({ id, label: id, category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true });
  const ports: ReceiptPorts = { ...f.ports, entry: { ...fixtureEntry(), legs: [leg("wrapper-cwd"), leg("wrapper-root")] },
    proofs: async context => { seen.push(context.group); return Object.fromEntries(context.entry.legs.map(row => [row.id, { status: "pass" as const, cause: "ok" as const }])); } };
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports);
  expect(seen).toEqual(["wrapper"]);                                            // a lone group is named: an unnamed call would run every Claude producer
  expect(summary.legs.map(row => row.status)).toEqual(["pass", "pass"]);
});

for (const [name, scan] of [["an unreadable process table", async () => undefined], ["a leftover without any group marker", async () => true]] as const) {
  test(`#2466 the whole-run check after a lone Claude group: ${name} is not a clean receipt`, async () => {
    const f = fixture();
    const leg = (id: string) => ({ id, label: id, category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true });
    const ports: ReceiptPorts = { ...f.ports, scanRoot: scan, entry: { ...fixtureEntry(), legs: [leg("wrapper-cwd")] },
      proofs: async context => Object.fromEntries(context.entry.legs.map(row => [row.id, { status: "pass" as const, cause: "ok" as const }])) };
    const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports);
    expect(summary.ownedStopConfirmed).toBe(false); expect(summary.eligible).toBe(false);
  });
}
test("#2466 a clean whole-run check leaves a lone Claude group's receipt as it was", async () => {
  const f = fixture();
  const ports: ReceiptPorts = { ...f.ports, scanRoot: async () => false, entry: { ...fixtureEntry(), legs: [{ id: "wrapper-cwd", label: "x", category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true }] },
    proofs: async context => Object.fromEntries(context.entry.legs.map(row => [row.id, { status: "pass" as const, cause: "ok" as const }])) };
  expect((await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports)).ownedStopConfirmed).toBe(true);
});

test("#2479 a rejected final scan writes a failed receipt without the process error", async () => {
  const f = fixture();
  const ports: ReceiptPorts = {
    ...f.ports,
    entry: { ...fixtureEntry(), legs: [{ id: "wrapper-cwd", label: "wrapper", category: "linux-ci", runnerOS: ["macos"], requiredForAdmission: true }] },
    proofs: async () => ({ "wrapper-cwd": { status: "pass", cause: "ok" } }),
    scanRoot: async () => { throw new Error("PRIVATE_SCAN_ERROR"); },
  };
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true }, ports);
  const { json, markdown } = output(summary, f.out);
  expect(json).toMatchObject({ outcome: "fail", ownedStopConfirmed: false, eligible: false });
  expect(markdown).toContain("Outcome: fail");
  expect(markdown).toContain("Owned stop confirmed: false");
  expect(JSON.stringify(json) + markdown).not.toContain("PRIVATE_SCAN_ERROR");
});

test("#2466 after a failed install a leg of an id with no producer keeps producer-not-committed, and a producer id's legs carry the install cause", async () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  for (const [id, expected, platform, os] of [["kimi-tui", "producer-not-committed", "linux", "linux"], ["claude-implementer", "install-unavailable", "darwin", "macos"]] as const) {
    const f = fixture(), entry = manifest.entries[id]!;
    const ports: ReceiptPorts = { ...f.ports, entry, platform, architecture: "arm64", install: async () => { throw new ReceiptError("install-unavailable"); } };
    const summary = await runCompatReceipt({ id: id as never, version, out: f.out, disposableRunner: true }, ports);
    const runnable = entry.legs.filter(leg => leg.runnerOS.includes(os) && !["account-or-model", "tui-desktop"].includes(leg.category) && !["source-impact", "source-review", "source-comparison", "upstream-impact-review", "tag-binding", "reviewed-optional-lifecycle-replay"].includes(leg.id));
    expect(runnable.length).toBeGreaterThan(0);
    for (const leg of runnable) expect(summary.legs.find(row => row.id === leg.id)?.cause).toBe(expected);
  }
});

test("#2466 a reference-only version cannot act as a verified control", async () => {
  const f = fixture();
  const summary = await runCompatReceipt({ id: "claude-channel", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, scanRoot: async () => false,
    proofs: async context => Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail", cause: "proof-failed" }])),
  });
  expect(summary).toMatchObject({ control: "control-unavailable", outcome: "fail", eligible: false });
  expect(f.contexts).toHaveLength(1);
});

for (const expected of ["both", "candidate-only", "control-unavailable"]) test(`#2466 T3 ${expected} repeats only the failed group in a fresh home`, async () => {
  const f = fixture(), groups: string[] = [];
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, entry: groupedEntry(), scanRoot: async () => false,
    proofs: async context => {
      groups.push(context.group!);
      const candidate = context.version === version;
      if (!candidate && expected === "control-unavailable") throw new ReceiptError("timeout");
      const results: ProofResults = {};
      for (const leg of context.entry.legs) results[leg.id] = leg.id === "write-deny" && (candidate || expected === "both")
        ? { status: "fail", cause: "proof-failed" } : { status: "pass", cause: "ok" };
      return results;
    },
  });
  expect(groups).toEqual(["write", "wrapper", "write"]);
  expect(f.contexts[0]!.home).not.toBe(f.contexts[1]!.home);
  expect(f.contexts[1]!.version).toBe(COMPAT["claude-implementer"].verified.at(-1)!);
  expect(summary).toMatchObject({ control: expected, eligible: false, outcome: "fail", version });
  expect(output(summary, f.out).markdown).toContain(expected);
});

test("#2466 T3 an exhausted deadline keeps the failed candidate and starts no control", async () => {
  const f = fixture();
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, entry: groupedEntry(), limits: { totalMs: 1000, groupMs: 1000 },
    proofs: async context => { await stall(context.signal); return {}; }, scanRoot: async () => false,
  });
  expect(f.contexts).toHaveLength(1);
  expect(summary).toMatchObject({ control: "control-unavailable", eligible: false, outcome: "fail", version });
  expect(output(summary, f.out).json).toMatchObject({ control: "control-unavailable" });
});

test("#2466 a timed-out candidate install never starts a comparison", async () => {
  const f = fixture(), installs: string[] = [];
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, entry: groupedEntry(),
    install: async context => { installs.push(context.version); throw new ReceiptError("timeout"); },
  });
  expect(installs).toEqual([version]);
  expect(summary.installation).toMatchObject({ status: "fail", cause: "timeout" });
  expect(summary.legs.every(leg => leg.cause === "timeout")).toBe(true);
  expect(output(summary, f.out).json).not.toHaveProperty("control");
});

for (const fault of ["candidate cleanup", "control cleanup", "control install", "same version"]) {
  test(`#2466 ${fault} cannot provide a comparison even with a failed proof`, async () => {
    const f = fixture(), id = "claude-implementer", verified = COMPAT[id].verified.at(-1)!;
    const selected = fault === "same version" ? verified : version;
    const installs: string[] = [], proofs: string[] = [];
    const summary = await runCompatReceipt({ id, version: selected, out: f.out, disposableRunner: true, control: true }, {
      ...f.ports, entry: groupedEntry(),
      install: async (...args) => {
        installs.push(args[0].version);
        // The failed install can give every prevented leg the same cause as a real proof failure.
        if (installs.length === 2 && fault === "control install") throw new ReceiptError("proof-failed");
        return f.ports.install!(...args);
      },
      scanRoot: async () => fault === (installs.length === 1 ? "candidate cleanup" : "control cleanup"),
      proofs: async context => {
        proofs.push(context.version);
        return Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail", cause: "proof-failed" }]));
      },
    });
    expect(installs).toEqual(fault.startsWith("control") ? [selected, verified] : [selected]);
    expect(proofs).toEqual(fault === "control cleanup" ? [selected, selected, verified, verified] : [selected, selected]);
    expect(summary).toMatchObject({ version: selected, control: "control-unavailable", outcome: "fail",
      eligible: false, ownedStopConfirmed: fault !== "candidate cleanup" });
    expect(output(summary, f.out).json.control).toBe("control-unavailable");
  });
}

test("#2466 a control finishing at the remaining deadline cannot classify the failure", async () => {
  const f = fixture(), totalMs = 10_000;
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control: true }, {
      ...f.ports, entry: groupedEntry(), limits: { ...f.ports.limits, totalMs },
      proofs: async context => Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail", cause: "proof-failed" }])),
      scanRoot: async () => {
        // The candidate used part of the total. The control uses exactly the rest during teardown.
        clock.mockReturnValue(f.contexts.length === 1 ? 1000 : totalMs);
        return false;
      },
    });
    expect(f.contexts.map(context => context.limits.totalMs)).toEqual([totalMs, totalMs - 1000]);
    expect(summary).toMatchObject({ elapsedMs: totalMs, control: "control-unavailable", outcome: "fail", eligible: false });
  } finally { clock.mockRestore(); }
});

test("#2466 only an enabled comparison of a proof failure starts a control", async () => {
  for (const control of [false, true]) {
    const f = fixture();
    const cause = control ? "input" : "proof-failed";
    const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control }, {
      ...f.ports, entry: groupedEntry(), scanRoot: async () => false,
      proofs: async context => Object.fromEntries(context.entry.legs.map(leg => [leg.id, { status: "fail", cause }])),
    });
    expect(f.contexts).toHaveLength(1);
    expect(summary.legs.every(leg => leg.status === "fail" && leg.cause === cause)).toBe(true);
    expect(summary).not.toHaveProperty("control");
  }
});

test("#2466 a partial control cannot classify two failed legs from one passing result", async () => {
  const f = fixture(), entry = groupedEntry(), compared: string[] = [];
  const summary = await runCompatReceipt({ id: "claude-implementer", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, entry,
    scanRoot: async () => {
      // Simulate a lost leg in control selection after the candidate results are complete.
      entry.legs = entry.legs.filter(leg => leg.id !== "write-deny");
      return false;
    },
    proofs: async context => {
      const results: ProofResults = {};
      for (const leg of context.entry.legs) {
        if (context.version !== version) compared.push(leg.id);
        results[leg.id] = context.version === version && context.group === "write"
          ? { status: "fail", cause: "proof-failed" } : { status: "pass", cause: "ok" };
      }
      return results;
    },
  });
  expect(summary.legs.filter(leg => leg.status === "fail").map(leg => leg.id)).toEqual(["write-allow", "write-deny"]);
  expect(compared).toEqual(["write-allow"]);
  expect(summary).toMatchObject({ control: "control-unavailable", eligible: false });
});

for (const scenario of ["control passes", "same prompt", "mixed failures", "control timeout"]) {
  test(`#2466 review Kimi organization prompt: ${scenario}`, async () => {
    const f = fixture(), id = "kimi-review", candidate = "2.11.0";
    const summary = await runCompatReceipt({ id, version: candidate, out: f.out, disposableRunner: true, control: true }, {
      ...f.ports, entry: undefined,
      proofs: async context => {
        const results: ProofResults = {};
        for (const { id } of context.entry.legs) results[id] = { status: "pass", cause: "ok" };
        if (context.version === candidate || scenario === "same prompt" || scenario === "mixed failures")
          results["native-tool-loop"] = { status: "fail", cause: "organization-prompt" };
        if (context.version === candidate && scenario === "mixed failures")
          results.inventory = { status: "fail", cause: "proof-failed" };
        if (context.version !== candidate && scenario === "control timeout")
          results["native-tool-loop"] = { status: "fail", cause: "timeout" };
        return results;
      },
    });
    expect(f.contexts.map(context => context.version)).toEqual([candidate, COMPAT[id].verified.at(-1)!]);
    const control = scenario === "control passes" ? "candidate-only" : scenario === "control timeout" ? "control-unavailable" : "both";
    expect(summary).toMatchObject({ outcome: "fail", eligible: false, control, version: candidate });
    const failures = summary.legs.filter(leg => leg.status === "fail").map(leg => [leg.id, leg.cause]);
    expect(failures).toEqual([...(scenario === "mixed failures" ? [["inventory", "proof-failed"]] : []), ["native-tool-loop", "organization-prompt"]]);
    expect(output(summary, f.out).markdown).toContain("Control: " + control);
  });
}

test("#2466 review Jcode telemetry still needs source review on the verified control", async () => {
  const f = fixture();
  const summary = await runCompatReceipt({ id: "jcode", version, out: f.out, disposableRunner: true, control: true }, {
    ...f.ports, entry: undefined,
    proofs: async context => {
      const results: ProofResults = {};
      for (const { id } of context.entry.legs) results[id] = { status: "pass", cause: "ok" };
      results.telemetry = context.version === version ? { status: "fail", cause: "proof-failed" }
        : { status: "not-run", cause: "source-review-required" };
      return results;
    },
  });
  expect(f.contexts.map(context => context.version)).toEqual([version, COMPAT.jcode.verified.at(-1)!]);
  expect(summary).toMatchObject({ outcome: "fail", eligible: false, control: "control-unavailable" });
});
