import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCompatReceipt } from "../scripts/compat-receipt.ts";
import { runCapabilityProofs } from "../scripts/compat-receipts/proofs/capabilities.ts";
import { runBoundedReceiptCommand } from "../scripts/compat-receipts/runner.ts";
import type { CommandResult, ManifestEntry, ProofContext } from "../scripts/compat-receipts/types.ts";

// #1808: the listing-shape producers of kimi-capabilities and qwen-capabilities, driven ONLY by a fake executable (test/fakes/compat-receipt-capabilities.cjs). No real
// candidate, account, key, model, home or network is used, and no real Kimi or Qwen is started. A pass here shows the producer's logic, not any real CLI.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const FAKE = join(import.meta.dir, "fakes/compat-receipt-capabilities.cjs");
const VERSION = "9.8.7";
type Kind = "kimi" | "qwen";

function fixture(kind: Kind, fault?: string, options: { marker?: boolean; version?: string; run?: ProofContext["run"]; id?: ProofContext["id"] } = {}): { context: ProofContext; root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "ahub-capabilities-receipt-")); roots.push(root);
  const home = join(root, "home"), prefix = join(root, "prefix"), cwd = join(root, "project");
  for (const folder of [home, cwd]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const packageRoot = kind === "qwen" ? join(prefix, "node_modules/@qwen-code/qwen-code") : join(prefix, "kimi");
  mkdirSync(packageRoot, { recursive: true, mode: 0o700 });
  const dir = packageRoot;
  writeFileSync(join(dir, "fixture.json"), JSON.stringify({ version: options.version ?? VERSION, fault }));
  let command: string;
  if (kind === "qwen") {
    // The producer starts `node cli-entry.js --acp ...`, so the fake is the cli-entry.js of a fake package.
    copyFileSync(FAKE, join(packageRoot, "cli-entry.js"));
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@qwen-code/qwen-code", version: options.version ?? VERSION }));
    command = join(packageRoot, "cli-entry.js");
  } else {
    // A native Kimi binary is one executable: here a shell script that runs the fake with Node, so the NODE_OPTIONS preloads reach it the way they would a Node-based candidate.
    const node = Bun.which("node")!;
    copyFileSync(FAKE, join(packageRoot, "agent.cjs"));
    command = join(packageRoot, "kimi");
    writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(node)} "$(dirname "$0")/agent.cjs" "$@"\n`, { mode: 0o755 });
  }
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, PARENT_CANARY_KEY: "PARENT_CANARY" };
  for (const name of ["TMPDIR", "XDG_CONFIG_HOME", "AGENTHUB_HOME"]) { const folder = join(root, name.toLowerCase()); mkdirSync(folder, { mode: 0o700 }); env[name] = folder; }
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../scripts/compat-receipts/manifest.json"), "utf8")) as { entries: Record<string, ManifestEntry> };
  const id = options.id ?? (kind === "qwen" ? "qwen-capabilities" : "kimi-capabilities");
  const integrity = kind === "qwen" ? `sha512-${createHash("sha512").update("x").digest("base64")}` : `sha256:${createHash("sha256").update("x").digest("hex")}`;
  const context: ProofContext = { id, version: VERSION, root, home, prefix, cwd, env, signal: new AbortController().signal,
    limits: { totalMs: 30_000, installMs: 1000, legMs: 20_000, outputBytes: 1024 * 1024, artifactBytes: 1024 * 1024, expandedBytes: 2 * 1024 * 1024, archiveEntries: 10 },
    artifact: { method: kind === "qwen" ? "npm-exact" : "github-release-asset-checksum", integrity, packageRoot: kind === "qwen" ? packageRoot : prefix, command: [command] },
    entry: manifest.entries[id]!, run: options.run ?? runBoundedReceiptCommand };
  void options.marker;
  return { context, root, dir };
}
const leg = async (kind: Kind, fault?: string, options?: Parameters<typeof fixture>[2]) => {
  const f = fixture(kind, fault, options);
  const result = await runCapabilityProofs(f.context);
  return { result: result["listing-shape"], f, whole: result };
};
/** The fake helper carries its own `helper-ready` path in argv, so only this test's helper matches. Only pgrep status 1 means none: any other status is an error. */
const helperStatus = (dir: string): "alive" | "gone" => {
  const run = Bun.spawnSync(["pgrep", "-f", join(dir, "helper-ready")]);
  if (run.exitCode === 0) return "alive";
  if (run.exitCode === 1) return "gone";
  throw new Error(`pgrep failed with status ${run.exitCode}`);
};
const helpersGone = async (dir: string) => {
  expect(helperStatus(dir)).toBe("alive");
  for (let i = 0; i < 120; i++) {
    if (helperStatus(dir) === "gone") return;
    await Bun.sleep(100);
  }
  throw new Error("a fake helper is still running");
};
const PASS = { status: "pass", cause: "ok" } as const;
const kinds: Kind[] = ["kimi", "qwen"];

for (const kind of kinds) {
  test(`${kind}: a fake that matches the recorded shape passes, with no prompt, no parent value and no leftover process`, async () => {
    const { result, f, whole } = await leg(kind);
    expect(result).toEqual(PASS);
    expect(Object.keys(whole)).toEqual(["listing-shape"]);
    expect(existsSync(join(f.dir, "prompt-seen.log"))).toBe(false);
    const output = JSON.parse(readFileSync(join(f.root, `capabilities-${kind}`, "result.json"), "utf8"));
    expect(output).toMatchObject({ status: "pass", cause: "ok", shape: "match", marker: true, networkAttempts: 0, groupGone: true, promptsSent: 0 });
    // The result carries fixed codes and counts only: no listing text, path or environment value.
    const text = JSON.stringify(output);
    for (const forbidden of ["PARENT_CANARY", f.root, "Show status", "Review the diff", "probe-fixture"]) expect(text, forbidden).not.toContain(forbidden);
    expect(Object.keys(output.counts).sort()).toEqual(["builtins", "extras", "skills"]);
  }, 20_000);

  // Each fault must fail for ITS reason: the driver names the difference with a fixed code, so a fault that failed for another cause would not match.
  const EXPECTED: Record<Kind, Record<string, string>> = {
    kimi: { "builtins-order": "builtins-order", "missing-builtin": "builtins-order", "second-skill": "skill-prefix", "no-fixture-skill": "skill-prefix", duplicate: "duplicate",
      "odd-name": "name-form", "extra-field": "entry-keys", "wrong-identity": "identity", "wrong-version": "identity", malformed: "malformed", "foreign-session": "late-or-missing" },
    qwen: { "unknown-source": "unknown-source", "extra-field": "entry-keys", "extra-meta": "meta-keys", "builtin-as-skill": "builtin-sample", duplicate: "duplicate",
      "second-fixture": "fixture-skill", "no-fixture-skill": "fixture-skill", "wrong-identity": "identity", "wrong-version": "identity", malformed: "malformed", "foreign-session": "late-or-missing" },
  };
  for (const [fault, shape] of Object.entries(EXPECTED[kind])) {
    test(`${kind}: ${fault} is a failure named ${shape}, never a pass`, async () => {
      const { result, f } = await leg(kind, fault, fault === "foreign-session" ? undefined : undefined);
      expect(result?.status, fault).toBe("fail");
      const output = JSON.parse(readFileSync(join(f.root, `capabilities-${kind}`, "result.json"), "utf8"));
      expect(output.shape, fault).toBe(shape);
      expect(output.status).toBe("fail");
    }, 20_000);
  }

  test(`${kind}: an update that arrives before the session answer still counts`, async () => {
    expect((await leg(kind, "early")).result).toEqual(PASS);
  }, 20_000);

  test(`${kind}: an update that never arrives times out as a failure, and an early exit or oversized output is a failure`, async () => {
    const late = fixture(kind, "late");
    late.context.limits.legMs = 4000;
    const slow = await runCapabilityProofs(late.context);
    expect(slow["listing-shape"]?.status).toBe("fail");
    for (const fault of ["exit-early", "oversized"]) expect((await leg(kind, fault)).result?.status, fault).toBe("fail");
  }, 20_000);

  test(`${kind}: a network attempt by the candidate fails the leg and a clean run leaves an empty network log`, async () => {
    const { result, f } = await leg(kind, "network");
    expect(result?.status).toBe("fail");
    const log = join(f.root, `capabilities-${kind}`, "network.log");
    expect(existsSync(log) && readFileSync(log, "utf8").includes("blocked")).toBe(true);
  }, 20_000);

  for (const fault of ["log-junk", "log-symlink", "log-dir", "log-huge"]) {
    test(`${kind}: a network log that is not absent or an empty regular file (${fault}) is never a pass`, async () => {
      const { result, f } = await leg(kind, fault);
      expect(result).toMatchObject({ status: "fail" });
      expect(JSON.parse(readFileSync(join(f.root, `capabilities-${kind}`, "result.json"), "utf8")).networkAttempts).toBe(-1);
    }, 20_000);
  }

  const recorded = async (kind: Kind, fault: string | undefined, pause = false) => {
    const f = fixture(kind, fault);
    const inner = f.context.run, record = join(f.root, "killpg.json");
    f.context.run = async (argv, options) => {
      const wrapped = [argv[0]!, join(import.meta.dir, "fakes/compat-driver-killpg-record.py"), argv[argv.length - 2]!, argv[argv.length - 1]!, record];
      return inner(wrapped, { ...options, env: pause ? { ...options.env, RECORD_PAUSE_AFTER_COMPARE: "1" } : options.env });
    };
    const result = (await runCapabilityProofs(f.context))["listing-shape"];
    return { f, result, calls: JSON.parse(readFileSync(record, "utf8")) as { signal: number; reapedBefore: boolean }[] };
  };

  test(`${kind}: a clean run sends SIGTERM to a live leader and no group signal after the reap`, async () => {
    const { calls, result } = await recorded(kind, undefined);
    expect(result).toEqual(PASS);
    expect(calls.filter(call => call.signal !== 0 && call.reapedBefore)).toEqual([]);
    expect(calls.some(call => call.signal === 15)).toBe(true);
  }, 20_000);

  test(`${kind}: a helper that outlives a live leader's stop gets no group signal after the reap`, async () => {
    const { calls, f } = await recorded(kind, "survivor");
    expect(calls.filter(call => call.signal !== 0 && call.reapedBefore)).toEqual([]);
    await helpersGone(f.dir);
  }, 20_000);

  test(`${kind}: a leader that already exited while a helper of its group still runs gets no nonzero group signal, and the leg fails with cleanup`, async () => {
    const { calls, result, f } = await recorded(kind, "leader-exits", true);
    expect(result).toEqual({ status: "fail", cause: "cleanup" });
    expect(calls.filter(call => call.signal !== 0)).toEqual([]);
    await helpersGone(f.dir);
  }, 20_000);

  test(`${kind}: a candidate that cannot be shown to have loaded the marker preload is not-run, never a pass`, async () => {
    const f = fixture(kind);
    // The native binary ignores NODE_OPTIONS: the command port is told to drop it from the environment the driver hands the candidate.
    const inner = f.context.run;
    f.context.run = async (argv, options) => {
      const config = argv[argv.length - 1]!;
      if (config.endsWith("input.json")) {
        const value = JSON.parse(readFileSync(config, "utf8")); delete value.env.NODE_OPTIONS; rmSync(config); writeFileSync(config, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      }
      return inner(argv, options);
    };
    const result = (await runCapabilityProofs(f.context))["listing-shape"];
    expect(result).toEqual({ status: "not-run", cause: "input" });
  }, 20_000);

  test(`${kind}: a marker line naming another process is not proof that the candidate loaded the preload`, async () => {
    const f = fixture(kind, "foreign-marker");
    const inner = f.context.run;
    f.context.run = async (argv, options) => {
      const config = argv[argv.length - 1]!;
      if (config.endsWith("input.json")) {
        // Keep the network guard, drop only the marker preload, so the marker file holds just the line the candidate wrote about someone else.
        const value = JSON.parse(readFileSync(config, "utf8"));
        value.env.NODE_OPTIONS = value.env.NODE_OPTIONS.split(" --require ").slice(0, 1).join(" --require ");
        rmSync(config); writeFileSync(config, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      }
      return inner(argv, options);
    };
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "not-run", cause: "input" });
  }, 20_000);

  test(`${kind}: a helper of the candidate that outlives its stop is a cleanup failure, never a pass`, async () => {
    const { result, f } = await leg(kind, "survivor");
    expect(result?.status).toBe("fail");
    expect(JSON.parse(readFileSync(join(f.root, `capabilities-${kind}`, "result.json"), "utf8"))).toMatchObject({ survivor: true, status: "fail", cause: "cleanup" });
    // No group signal follows the reap, so the helper lives on until it ends by itself (about 8 s). Wait, bounded, until it is gone.
    await helpersGone(f.dir);
  }, 20_000);

  test(`${kind}: the driver itself fails a surviving helper even when the command port reports a clean stop`, async () => {
    const f = fixture(kind, "survivor");
    const inner = f.context.run;
    f.context.run = async (argv, options): Promise<CommandResult> => ({ ...(await inner(argv, options)), ownedStopConfirmed: true, survivorDetected: false });
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "fail", cause: "cleanup" });
    await helpersGone(f.dir);
  }, 20_000);

  test(`${kind}: after the reap a PermissionError is not shown gone yet, only a lookup failure is, and PermissionError throughout is a cleanup failure`, async () => {
    const faulted = (mode: string) => {
      const f = fixture(kind);
      const inner = f.context.run;
      f.context.run = async (argv, options) => inner([argv[0]!, join(import.meta.dir, "fakes/compat-driver-fault.py"), argv[argv.length - 2]!, argv[argv.length - 1]!, mode], options);
      return f.context;
    };
    expect((await runCapabilityProofs(faulted("perm-then-gone")))["listing-shape"]).toEqual(PASS);
    expect((await runCapabilityProofs(faulted("perm-always")))["listing-shape"]).toEqual({ status: "fail", cause: "cleanup" });
  }, 20_000);

  test(`${kind}: a candidate that needs about 300 ms to exit after SIGTERM still passes`, async () => {
    expect((await leg(kind, "term-slow")).result).toEqual(PASS);
  }, 20_000);

  test(`${kind}: a leader that ignores SIGTERM is killed while it is unreaped, and the leg fails with cleanup`, async () => {
    const f = fixture(kind, "leader-ignores-term");
    const inner = f.context.run, record = join(f.root, "killpg.json");
    f.context.run = async (argv, options) => inner([argv[0]!, join(import.meta.dir, "fakes/compat-driver-killpg-record.py"), argv[argv.length - 2]!, argv[argv.length - 1]!, record], options);
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "fail", cause: "cleanup" });
    const calls = JSON.parse(readFileSync(record, "utf8")) as { signal: number; reapedBefore: boolean }[];
    expect(calls.map(call => call.signal).filter(n => n !== 0).slice(0, 2)).toEqual([15, 9]);
    expect(calls.filter(call => call.signal !== 0 && call.reapedBefore)).toEqual([]);
  }, 20_000);

  test(`${kind}: a cleanup the command port cannot confirm fails the leg`, async () => {
    const f = fixture(kind);
    const inner = f.context.run;
    f.context.run = async (argv, options): Promise<CommandResult> => ({ ...(await inner(argv, options)), ownedStopConfirmed: false });
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "fail", cause: "cleanup" });
  }, 20_000);

  test(`${kind}: an artifact changed during the run is an integrity failure`, async () => {
    const f = fixture(kind);
    const inner = f.context.run;
    const target = kind === "qwen" ? join(f.dir, "cli-entry.js") : join(f.dir, "kimi");
    f.context.run = async (argv, options) => { const out = await inner(argv, options); writeFileSync(target, readFileSync(target, "utf8") + "\n// changed\n", { mode: 0o755 }); return out; };
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "fail", cause: "integrity" });
  }, 20_000);

  test(`${kind}: a cancelled run reports cancelled, and nothing is left under the artifact`, async () => {
    const f = fixture(kind), controller = new AbortController();
    f.context.signal = controller.signal; controller.abort();
    expect((await runCapabilityProofs(f.context))["listing-shape"]).toMatchObject({ status: "fail" });
    expect(readdirSync(f.dir).filter(name => name.startsWith("prompt"))).toEqual([]);
  }, 20_000);
}

test("qwen: a long runner TMPDIR still leaves the private socket within 103 bytes", async () => {
  const f = fixture("qwen");
  const parent = join(f.root, "runner-".repeat(16));
  mkdirSync(parent, { mode: 0o700 });
  const previous = process.env.TMPDIR;
  let root = "", mode = 0, runtime = "", tmp = "";
  try {
    process.env.TMPDIR = parent;
    expect(Buffer.byteLength(tmpdir())).toBeGreaterThan(103);
    const result = await runCompatReceipt({ id: "qwen-capabilities", version: VERSION, out: join(f.root, "out"), disposableRunner: true }, {
      disposable: true, platform: "darwin", architecture: "arm64",
      install: async context => {
        root = context.root;
        roots.push(root);
        mode = statSync(root).mode & 0o777;
        const packageRoot = join(context.prefix, "qwen");
        mkdirSync(packageRoot, { mode: 0o700 });
        for (const file of ["cli-entry.js", "fixture.json", "package.json"]) copyFileSync(join(f.dir, file), join(packageRoot, file));
        return { ...f.context.artifact, packageRoot, command: [join(packageRoot, "cli-entry.js")] };
      },
      proofs: async context => {
        const results = await runCapabilityProofs(context);
        const { env } = JSON.parse(readFileSync(join(context.root, "capabilities-qwen", "input.json"), "utf8"));
        runtime = env.XDG_RUNTIME_DIR;
        tmp = env.TMPDIR;
        return results;
      },
    });
    expect(result.legs.find(leg => leg.id === "listing-shape")).toMatchObject(PASS);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  expect(mode).toBe(0o700);
  expect(runtime).toBe(tmp);
  expect(runtime).toBe(join(root, "capabilities-qwen", "tmp"));
  expect(Buffer.byteLength(join(runtime, "qwen-socks", "2147483647.sock"))).toBeLessThanOrEqual(103);
}, 20_000);

test("qwen: substituting either web target keeps seven denials with one unknown", async () => {
  for (const fault of ["wrong-get", "wrong-post"]) {
    const { f, result } = await leg("qwen", fault);
    expect(result).toEqual({ status: "fail", cause: "proof-failed" });
    const codes = readFileSync(join(f.root, "capabilities-qwen", "network.log"), "utf8").trimEnd().split("\n");
    const expected = ["unknown", "peer-socket", "startup-get", "startup-post", "startup-post", "startup-post",
      fault === "wrong-get" ? "startup-post" : "startup-get"];
    expect(codes.sort()).toEqual(expected.map(code => "blocked network attempt: " + code).sort());
  }
}, 20_000);

test("qwen: the startup multiset is order independent and accepts only the private process socket", async () => {
  for (const fault of [undefined, "socket-string"]) {
    const { result, f } = await leg("qwen", fault);
    expect(result).toEqual(PASS);
    const dir = join(f.root, "capabilities-qwen");
    const { env } = JSON.parse(readFileSync(join(dir, "input.json"), "utf8"));
    expect(env.XDG_RUNTIME_DIR).toBe(env.TMPDIR);
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).startupDenials).toBe(7);
    expect(readFileSync(join(dir, "network.log"), "utf8").split("\n")[4]).toBe("blocked network attempt: peer-socket");
  }
}, 20_000);

for (const fault of ["socket-outside", "socket-prefix", "socket-stem", "socket-length", "socket-alphabet", "socket-other-pid",
  "socket-extension", "socket-traversal", "socket-link", "socket-tcp", "socket-mixed", "extra-socket", "missing-socket",
  "missing-post", "wrong-post", "wrong-get", "no-denials"]) {
  test(`qwen: startup denies the ${fault} substitution or count change`, async () => {
    const { result, f } = await leg("qwen", fault);
    expect(result).toEqual({ status: "fail", cause: "proof-failed" });
    const dir = join(f.root, "capabilities-qwen");
    expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).shape).toBe("match");
    if (fault.startsWith("socket-") || fault === "wrong-post") {
      const codes = readFileSync(join(dir, "network.log"), "utf8").trimEnd().split("\n");
      expect(codes).toHaveLength(7);
      expect(codes).toContain("blocked network attempt: unknown");
      for (const code of codes) expect(code).toMatch(/^blocked network attempt: (startup-get|startup-post|peer-socket|unknown)$/);
    }
  }, 20_000);
}

test("qwen: listing starts with skills enabled as in the recorded ACP session", async () => {
  expect((await leg("qwen", "bare-hides-skills")).result).toEqual(PASS);
}, 20_000);

test("qwen: both boolean isSkill values are valid alongside the recorded metadata", async () => {
  expect((await leg("qwen", "is-skill")).result).toEqual(PASS);
}, 20_000);

for (const fault of ["is-skill-number", "is-skill-string", "is-skill-null", "is-skill-extra"]) {
  test(`qwen: ${fault} still fails the closed metadata check`, async () => {
    const { result, f } = await leg("qwen", fault);
    expect(result).toEqual({ status: "fail", cause: "proof-failed" });
    const report = JSON.parse(readFileSync(join(f.root, "capabilities-qwen", "result.json"), "utf8"));
    expect(report.shape).toBe("meta-keys");
  }, 20_000);
}

test("qwen: an artifact whose package metadata names another version or package is refused before it is started", async () => {
  const f = fixture("qwen", undefined, { version: "1.2.3" });
  expect((await runCapabilityProofs(f.context))["listing-shape"]).toEqual({ status: "fail", cause: "integrity" });
  expect(existsSync(join(f.root, "capabilities-qwen"))).toBe(false);
});

test("another id has no producer here, and the codex leg stays without one", async () => {
  const f = fixture("kimi");
  expect(await runCapabilityProofs({ ...f.context, id: "codex-capabilities" })).toEqual({});
  expect(await runCapabilityProofs({ ...f.context, id: "qwen" })).toEqual({});
});

// kimi-acp (#1808 T3): the same candidate, marker, network-log, artifact and cleanup rules as kimi-capabilities, with the handshake leg only: no listing is waited for or compared.
const handshake = async (fault?: string, options: { version?: string } = {}) => {
  const f = fixture("kimi", fault, { ...options, id: "kimi-acp" });
  const whole = await runCapabilityProofs(f.context);
  return { result: whole["acp-handshake"], whole, f };
};
const resultFile = (f: { root: string }) => JSON.parse(readFileSync(join(f.root, "capabilities-kimi", "result.json"), "utf8"));

test("kimi-acp: a fake with the recorded identity and loadSession passes the handshake, sends no prompt and compares no listing", async () => {
  const { result, whole, f } = await handshake();
  expect(result).toEqual(PASS);
  expect(Object.keys(whole)).toEqual(["acp-handshake"]);
  expect(resultFile(f)).toMatchObject({ status: "pass", marker: true, networkAttempts: 0, groupGone: true, promptsSent: 0, counts: {} });
}, 20_000);

test("kimi-acp: it adds only loadSession, so a fake whose listing is wrong still passes while a missing loadSession fails", async () => {
  expect((await handshake("builtins-order")).result).toEqual(PASS); // the listing is not compared by this leg
  for (const fault of ["no-load-session"]) {
    const { result, f } = await handshake(fault);
    expect(result, fault).toEqual({ status: "fail", cause: "proof-failed" });
    expect(resultFile(f).shape, fault).toBe("capabilities");
  }
  for (const fault of ["wrong-identity", "wrong-version"]) {
    const { result, f } = await handshake(fault);
    expect(result, fault).toEqual({ status: "fail", cause: "proof-failed" });
    expect(resultFile(f).shape, fault).toBe("identity");
  }
}, 20_000);

test("kimi-acp: the marker, network, early exit and survivor rules of the listing leg hold for the handshake", async () => {
  const f = fixture("kimi", undefined, { id: "kimi-acp" });
  const inner = f.context.run;
  f.context.run = async (argv, options) => {
    const config = argv[argv.length - 1]!;
    if (config.endsWith("input.json")) { const value = JSON.parse(readFileSync(config, "utf8")); delete value.env.NODE_OPTIONS; rmSync(config); writeFileSync(config, JSON.stringify(value), { flag: "wx", mode: 0o600 }); }
    return inner(argv, options);
  };
  expect((await runCapabilityProofs(f.context))["acp-handshake"]).toEqual({ status: "not-run", cause: "input" });
  expect((await handshake("network")).result?.status).toBe("fail");
  expect((await handshake("exit-early")).result?.status).toBe("fail");
  const survivor = await handshake("survivor");
  expect(survivor.result).toEqual({ status: "fail", cause: "cleanup" });
  await helpersGone(survivor.f.dir);
}, 20_000);

// Only a RESPONSE to a request we sent is the answer: no `method`, the expected id as a JSON integer (never true or 1.0), exactly one of result or error. Anything else is skipped and never answered.
const IGNORED = ["req1-first", "req2-first", "method-result-first", "method-result-session-first", "bool-first", "float-first", "bool-session-first", "both-keys"];
const methodsOf = (f: { dir: string }) => [...readFileSync(join(f.dir, "methods.log"), "utf8").trim().split("\n"), ...(existsSync(join(f.dir, "methods-late.log")) ? readFileSync(join(f.dir, "methods-late.log"), "utf8").trim().split("\n") : [])]; // read after the run: the candidate is gone once the leg returned
for (const kind of ["kimi", "qwen"] as const) {
  test(`${kind}: a server request, a non-integer id or a message with both result and error before the real answer is skipped, in the listing leg`, async () => {
    for (const fault of IGNORED) {
      const f = fixture(kind, fault);
      expect((await runCapabilityProofs(f.context))["listing-shape"], `${kind} ${fault}`).toEqual(PASS);
      expect(methodsOf(f), fault).toEqual(["initialize", "session/new"]);
    }
  }, 60_000);
}
test("kimi-acp: the same skipped messages change nothing in the handshake, and exactly initialize and session/new are sent", async () => {
  for (const fault of IGNORED) {
    const { result, f } = await handshake(fault);
    expect(result, fault).toEqual(PASS);
    expect(methodsOf(f), fault).toEqual(["initialize", "session/new"]);
  }
  const { f } = await handshake();
  expect(methodsOf(f)).toEqual(["initialize", "session/new"]);
}, 60_000);
