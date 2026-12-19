import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { realPath } from "../src/hub/project.ts";
import { codexCoreDenyGlobs, codexReviewerBackend, denyCoversDirectory } from "../src/adapters/codex-review-isolation.ts";
import { compareNextCodexQuotaHome } from "../src/adapters/codex-appserver.ts";
import { writeTrust } from "../src/adapters/compat.ts";
import { ReviewerPrintPeer, type ReviewerPrepareContext } from "../src/adapters/reviewer-print.ts";

import { DEFAULT_CONFIG, startDaemon } from "../src/hub/daemon.ts";
import { ControlClient } from "../src/hub/control-client.ts";
import { HUB, newEnvelope } from "../src/hub/envelope.ts";

function fixture(mode = "ok") {
  const root = mkdtempSync(join(tmpdir(), "ahub-codex-review-proof-")), cwd = join(root, "repo");
  mkdirSync(cwd);
  const script = join(root, "fake.ts"), calls = join(root, "calls.jsonl");
  writeFileSync(calls, "");
  writeFileSync(script, `import { appendFileSync, renameSync } from "node:fs";
const [mode, calls, ...a] = process.argv.slice(2);
appendFileSync(calls!, JSON.stringify(a) + "\\n");
if(a[0] === "--version") { console.log(mode === "version" ? "codex-cli 0.165.0" : mode === "modern" ? "codex-cli 0.163.0" : "codex-cli 0.146.0"); process.exit(0); }
if(a[0] === "exec") {
 if(mode !== "capture-home") throw new Error("model must not run in isolation prepare");
 const capture = calls + ".env";
 const temporary = capture + ".tmp";
 await Bun.write(temporary, JSON.stringify({ HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME }));
 renameSync(temporary, capture);
 for(let i = 0; i < 400 && !await Bun.file(calls + ".release").exists(); i++) await Bun.sleep(5);
 process.exit(0);
}
// An unsettled promise alone exits with code 13 on Bun 1.5.
if(mode === "abort" || mode === "hang") await Bun.sleep(30_000);
if(mode === "overflow") { console.log("x".repeat(140000)); process.exit(0); }
if(a[0] === "features" && a[1] === "list") {
 const rows = mode === "featuresmissing" ? "plugins stable false" : mode === "featuresduplicate" ? "apps stable false\\napps stable false" : mode === "featuresmalformed" ? "apps stable unknown" : "apps stable " + (mode === "apps" ? "true" : "false") + "\\nplugins stable false\\nhooks stable false";
 console.log(rows);
} else if(a[0] === "mcp" && a[1] === "list") {
 const overridden = a.some(x => x.startsWith("mcp_servers="));
 const rows = [{name:"ambient",enabled:!overridden,transport:{type:mode === "transport" ? "unknown" : "stdio",command:"/usr/bin/false"}}];
 if(overridden) rows.push({name:"agent-hub",enabled:true,transport:{type:"stdio",command:"/usr/bin/false"}});
 if(mode === "collision") rows.push({name:"agent-hub",enabled:true,transport:{type:"stdio",command:"/usr/bin/false"}});
 if(mode === "drift" && overridden) rows.push({name:"new-ambient",enabled:true,transport:{type:"stdio",command:"/usr/bin/false"}});
 console.log(JSON.stringify(rows));
} else if(a[0] === "mcp" && a[1] === "get") console.log(JSON.stringify({name:"agent-hub",enabled:true,transport:{type:"stdio",command:mode === "hubcommand" ? "/bin/echo" : "/usr/bin/false",args:[],env:{}},enabled_tools:mode === "tools" ? ["hub_send"] : ["hub_review","hub_task_show"]}));
else if(a[0] === "sandbox") console.log(mode === "sandbox" ? "READ_ALLOWED" : "AHUB_CODEX_PUBLIC_READ\\nAHUB_CODEX_PRIVATE_DENIED\\nAHUB_CODEX_WRITE_DENIED" + (mode === "glob" ? "" : "\\nAHUB_CODEX_GLOB_PRIVATE_DENIED\\nAHUB_CODEX_ALIAS_PRIVATE_DENIED" + (mode === "core" ? "" : "\\nAHUB_CODEX_CORE_NAME_DENIED\\nAHUB_CODEX_CORE_STATE_DENIED" + (mode === "host" ? "" : "\\nAHUB_CODEX_HOST_CONFIG_DENIED\\nAHUB_CODEX_HOST_KUBE_DENIED\\nAHUB_CODEX_HOST_DOCKER_DENIED\\nAHUB_CODEX_HOST_ALIAS_DENIED"))));
else if(a[0] === "debug") console.log(mode === "catalog" ? "x".repeat(256000) : mode === "catalogoverflow" ? "x".repeat(4200000) : "{}");
else process.exit(1);
`);
  const ctx: ReviewerPrepareContext = { peer: "codex-review", cwd, sessionId: "fresh-proof", command: [process.execPath, script, mode, calls], signal: new AbortController().signal, mcpConfig: JSON.stringify({ mcpServers: { "agent-hub": { command: "/usr/bin/false", args: [] } } }), systemPrompt: "Review only", privatePaths: ["**/*.env", ".private", "nested/secret", "~/private-proof"] };
  return { root, cwd, script, calls, ctx, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("Codex isolation proves bounded MCP and sandbox before returning fixed ephemeral profile", async () => {
  const f = fixture();
  try {
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    expect(result.isolation).toMatchObject({ backend: "codex", version: "0.146.0", strictMcp: true, readOnly: true, ephemeral: true });
    expect(result.args).toContain("--ignore-user-config");
    expect(result.args).toContain("--ignore-rules");
    expect(result.args).toContain("--ephemeral");
    expect(result.args.some((arg, index) => arg === "--disable" && result.args[index + 1] === "apps")).toBe(true);
    expect(result.args).toContain('web_search="disabled"');
    expect(result.args).toContain("notify=[]");
    expect(result.args).toContain('approval_policy="never"');
    expect(result.args).not.toContain("--sandbox");
    expect(result.args.some(arg => arg.startsWith("default_permissions="))).toBe(true);
    const override = result.args.find(arg => arg.startsWith("mcp_servers="))!;
    const configured = Bun.TOML.parse(override) as { mcp_servers: Record<string, { enabled?: boolean; enabled_tools?: string[]; tools?: Record<string, { approval_mode: string }>; default_tools_approval_mode?: string }> };
    expect(configured.mcp_servers.ambient?.enabled).toBe(false);
    expect(configured.mcp_servers["agent-hub"]?.enabled_tools).toEqual(["hub_review", "hub_task_show"]);
    expect(configured.mcp_servers["agent-hub"]?.tools).toEqual({ hub_review: { approval_mode: "approve" }, hub_task_show: { approval_mode: "approve" } });
    for (const [name, server] of Object.entries(configured.mcp_servers)) {
      expect(server.default_tools_approval_mode).toBeUndefined();
      if (name !== "agent-hub") expect(server.tools).toBeUndefined();
    }
    const permissions = Bun.TOML.parse(result.args.find(arg => arg.startsWith("permissions="))!) as { permissions: Record<string, { filesystem: Record<string, string> }> };
    const filesystem = permissions.permissions["ahub-review"]!.filesystem;
    expect(filesystem[join(realPath(f.cwd), "**", ".private")]).toBe("deny");
    expect(filesystem[join(realPath(f.cwd), "**", "*nested/secret*")]).toBe("deny");
    expect(filesystem[join(realPath(f.cwd), "**", "*.private*")]).toBe("deny");
    expect(filesystem[join(realPath(f.cwd), "**", "*.private*", "**")]).toBe("deny");
    expect(filesystem[join(homedir(), "private-proof")]).toBe("deny");
    expect(Object.keys(filesystem).some(key => key.includes("/glob/**/*.env"))).toBe(true);
    expect(filesystem["/**/.env*"]).toBe("deny");
    expect(filesystem["/**/.agenthub/state"]).toBe("deny");
    expect(filesystem["/**/.agenthub/state/**"]).toBe("deny");
    expect(result.args).not.toContain("resume");
    const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(calls.some(args => args[0] === "exec")).toBe(false);
    expect(calls.filter(args => args[0] === "mcp" && args[1] === "list")).toHaveLength(2);
    expect(calls.some(args => args[0] === "features" && args[1] === "list")).toBe(true);
    await result.cleanup?.();
  } finally { f.close(); }
});

for (const mode of ["version", "apps", "featuresmissing", "featuresduplicate", "featuresmalformed", "transport", "collision", "drift", "tools", "hubcommand", "sandbox", "glob", "core", "host", "overflow"]) test(`Codex isolation refuses ${mode} without a model turn`, async () => {
  const f = fixture(mode);
  try {
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect(result).toHaveProperty("unavailable");
    expect(readFileSync(f.calls, "utf8")).not.toContain('["exec"');
  } finally { f.close(); }
});

test("Codex isolation refuses project-owned command prefixes", async () => {
  const f = fixture();
  try {
    const local = join(f.cwd, "fake.ts"); writeFileSync(local, "throw new Error('must not run')");
    expect(await codexReviewerBackend.prepare({ ...f.ctx, command: [process.execPath, local] })).toHaveProperty("unavailable");
  } finally { f.close(); }
});

test("Codex isolation abort stops the owned metadata process", async () => {
  const f = fixture("abort"), controller = new AbortController();
  try {
    const pending = codexReviewerBackend.prepare({ ...f.ctx, signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    expect(await pending).toHaveProperty("unavailable");
  } finally { f.close(); }
});


test("Codex receipt current rejects binary or config drift before model spawn", async () => {
  const f = fixture();
  try {
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    expect(result.current?.()).toBe(true);
    mkdirSync(join(f.cwd, ".codex")); writeFileSync(join(f.cwd, ".codex", "config.toml"), "# changed");
    expect(result.current?.()).toBe(false);
    await result.cleanup?.();
  } finally { f.close(); }
  const other = fixture();
  try {
    const result = await codexReviewerBackend.prepare(other.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    writeFileSync(other.script, readFileSync(other.script, "utf8") + "\n// changed");
    expect(result.current?.()).toBe(false);
    await result.cleanup?.();
  } finally { other.close(); }
});

// Native 0.146.0 bundles a catalog larger than the MCP inventory limit. Only its exit status is needed.
test("Codex configuration proof drains a bounded catalog without retaining it", async () => {
  for (const mode of ["catalog", "catalogoverflow"]) {
    const f = fixture(mode);
    try {
      const result = await codexReviewerBackend.prepare(f.ctx);
      expect("unavailable" in result).toBe(mode === "catalogoverflow");
      if (!("unavailable" in result)) await result.cleanup?.();
    } finally { f.close(); }
  }
});


test("Codex core policy translation conservatively adapts literals and refuses unfamiliar regexes", () => {
  expect(codexCoreDenyGlobs(["^credentials(\\.|$)", "\\.pem$", "^auth\\.json$"], [".agenthub/state"])).toEqual([
    "/**/credentials*", "/**/credentials*/**", "/**/*.pem", "/**/*.pem/**", "/**/auth.json", "/**/auth.json/**", "/**/.agenthub/state", "/**/.agenthub/state/**",
  ]);
  expect(() => codexCoreDenyGlobs(["^unknown[0-9]"], [])).toThrow("unverified core deny pattern");
  expect(() => codexCoreDenyGlobs(["unanchored"], [])).toThrow("unverified core deny pattern");
  expect(() => codexCoreDenyGlobs([], ["../state"])).toThrow("unverified core deny segment");
});


test("Codex metadata fence detects a same-content binary-prefix replacement while no child is running", async () => {
  const f = fixture();
  try {
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    expect(result.current?.()).toBe(true);
    const before = statSync(f.script), content = readFileSync(f.script);
    renameSync(f.script, `${f.script}.old`); writeFileSync(f.script, content);
    utimesSync(f.script, before.atime, before.mtime);
    expect(statSync(f.script).size).toBe(before.size);
    expect(result.current?.()).toBe(false);
    await result.cleanup?.();
  } finally { f.close(); }
});


test("Codex denies standard and configured credential roots from a synthetic HOME without hiding the checkout", async () => {
  const f = fixture(), home = join(f.root, "home"), xdg = join(f.root, "xdg"), linked = join(f.root, "linked-config");
  const values: Record<string, string> = { HOME: home, XDG_CONFIG_HOME: xdg, CODEX_HOME: join(f.root, "codex-home"), CLAUDE_CONFIG_DIR: join(f.root, "claude-home"), KIMI_CODE_HOME: join(f.root, "kimi-home") };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const dir of Object.values(values)) mkdirSync(dir, { recursive: true });
    mkdirSync(join(linked, "gh"), { recursive: true }); symlinkSync(linked, join(home, ".config"));
    writeFileSync(join(linked, "gh", "hosts.yml"), "synthetic credential canary");
    for (const [key, value] of Object.entries(values)) process.env[key] = value;
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    const parsed = Bun.TOML.parse(result.args.find(arg => arg.startsWith("permissions="))!) as { permissions: Record<string, { filesystem: Record<string, string> }> };
    const filesystem = parsed.permissions["ahub-review"]!.filesystem;
    for (const dir of [".config", ".ssh", ".aws", ".azure", ".kube", ".docker", ".gnupg", ".codex", ".claude", ".kimi", ".kimi-code", ".gemini"]) {
      expect(filesystem[join(realPath(home), dir)]).toBe("deny");
      expect(filesystem[join(realPath(home), dir, "**")]).toBe("deny");
    }
    for (const dir of [xdg, linked, values.CODEX_HOME!, values.CLAUDE_CONFIG_DIR!, values.KIMI_CODE_HOME!]) expect(filesystem[realPath(dir)]).toBe("deny");
    expect(filesystem[realPath(f.cwd)]).not.toBe("deny");
    expect(result.isolation.evidence).toContain("standard-host-credential-roots-denied");
    await result.cleanup?.();
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    f.close();
  }
});

for (const mode of ["checkout", "glob"] as const) test(`Codex refuses an unsafe configured credential root (${mode}) without a model turn`, async () => {
  const f = fixture(), previous = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = mode === "checkout" ? f.root : join(f.root, "config[unsupported]");
    expect(await codexReviewerBackend.prepare(f.ctx)).toHaveProperty("unavailable");
    expect(readFileSync(f.calls, "utf8")).not.toContain('["exec"');
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous;
    f.close();
  }
});


test("Codex denies absent credential descendants through a symlinked HOME and configured root", async () => {
  const f = fixture(), physical = join(f.root, "physical-home"), alias = join(f.root, "home-alias");
  mkdirSync(physical); symlinkSync(physical, alias);
  const values = { HOME: alias, XDG_CONFIG_HOME: join(alias, "nested", "future-config") };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, values);
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    const profile = Bun.TOML.parse(result.args.find(arg => arg.startsWith("permissions="))!) as { permissions: Record<string, { filesystem: Record<string, string> }> };
    const filesystem = profile.permissions["ahub-review"]!.filesystem;
    for (const suffix of [".kube", "nested/future-config"]) {
      for (const base of [alias, realPath(physical)]) {
        expect(filesystem[join(base, suffix)]).toBe("deny");
        expect(filesystem[join(base, suffix, "**")]).toBe("deny");
      }
    }
    await result.cleanup?.();
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    f.close();
  }
});


// #239: admission refuses a credential root it cannot resolve, names only its path class, and runs no model.
for (const standard of [".kube", ".docker"]) test(`Codex refuses a dangling ${standard} credential link and names only the root class`, async () => {
  const f = fixture(), home = join(f.root, "home"), previous = process.env.HOME;
  try {
    mkdirSync(home); symlinkSync(join(f.root, "removed-volume"), join(home, standard));
    process.env.HOME = home;
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect(result).toHaveProperty("unavailable");
    const reason = (result as { unavailable: string }).unavailable;
    expect(reason).toContain(`~/${standard}`);
    expect(reason).toContain("dangling");
    expect(reason).not.toContain(f.root);
    expect(readFileSync(f.calls, "utf8")).not.toContain('["exec"');
  } finally {
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    f.close();
  }
});

// Root bypasses directory mode bits; report this permission fixture as a skip there.
test.skipIf(process.getuid?.() === 0)("Codex refuses an unreadable ancestor of a credential root and names only the root class", async () => {
  const f = fixture(), home = join(f.root, "home"), locked = join(home, ".local"), previous = process.env.HOME;
  try {
    mkdirSync(join(locked, "share"), { recursive: true });
    chmodSync(locked, 0o000);
    process.env.HOME = home;
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect(result).toHaveProperty("unavailable");
    const reason = (result as { unavailable: string }).unavailable;
    expect(reason).toContain("~/.local/share/keyrings");
    expect(reason).toContain("unreadable");
    expect(reason).not.toContain(f.root);
    expect(readFileSync(f.calls, "utf8")).not.toContain('["exec"');
  } finally {
    chmodSync(locked, 0o755);
    if (previous === undefined) delete process.env.HOME; else process.env.HOME = previous;
    f.close();
  }
});

test("Codex names a configured credential root by its variable, not its value", async () => {
  const f = fixture(), previous = process.env.DOCKER_CONFIG;
  try {
    process.env.DOCKER_CONFIG = join(f.root, "docker[unsupported]");
    const reason = ((await codexReviewerBackend.prepare(f.ctx)) as { unavailable: string }).unavailable;
    expect(reason).toContain("$DOCKER_CONFIG");
    expect(reason).not.toContain(f.root);
  } finally {
    if (previous === undefined) delete process.env.DOCKER_CONFIG; else process.env.DOCKER_CONFIG = previous;
    f.close();
  }
});

test("Codex isolation names an unverified version, and the person's trust lifts only the pin; every proof still runs (#691)", async () => {
  const f = fixture("version");
  try {
    const refused = await codexReviewerBackend.prepare(f.ctx);
    expect(refused).toHaveProperty("unavailable");
    expect((refused as { unavailable: string }).unavailable).toContain("codex-cli) 0.165.0 (verified 0.146.0, 0.163.0, 0.164.0, 0.166.0, 0.169.0, 0.177.3)");
    expect((refused as { unavailable: string }).unavailable).toContain("ahub agents trust codex-review 0.165.0");
    writeTrust("codex-review", "0.165.0", false);
    const admitted = await codexReviewerBackend.prepare(f.ctx);
    expect(admitted).not.toHaveProperty("unavailable");
    const launch = admitted as Exclude<typeof admitted, { unavailable: string }>;
    expect(launch.isolation?.version).toBe("0.165.0");
    const proofs = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line)[0]);
    for (const step of ["features", "mcp", "sandbox"]) expect(proofs).toContain(step);
    await launch.cleanup?.();
  } finally { writeTrust("codex-review", "0.165.0", true); f.close(); }
});


test("Codex 0.163.0 retains all proofs and disables legacy notify in proofs and launch argv (#371)", async () => {
  const f = fixture("modern");
  try {
    const result = await codexReviewerBackend.prepare(f.ctx);
    expect("unavailable" in result).toBe(false);
    if ("unavailable" in result) return;
    try {
      expect(result.isolation.version).toBe("0.163.0");
      expect(result.isolation.evidence).toContain("legacy-notify-disabled");
      expect(result.args).toContain("notify=[]");
      const calls: string[][] = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(calls.some(args => args[0] === "exec")).toBe(false);
      expect(calls.filter(args => args[0] !== "--version").every(args => args.includes("notify=[]"))).toBe(true);
      expect(result.current?.()).toBe(true);
    } finally { await result.cleanup?.(); }
  } finally { f.close(); }
});

// #722: a refusal names a closed cause class, never a path, native text or token.
type Refused = { unavailable: string; causeClass?: string; detail?: string };
const refusalOf = async (mode: string, tweak?: (f: ReturnType<typeof fixture>) => void) => {
  const f = fixture(mode);
  try { tweak?.(f); return (await codexReviewerBackend.prepare(f.ctx)) as Refused; } finally { f.close(); }
};

test("#722 each refused proof leg names its cause class", async () => {
  const cases: [string, string][] = [
    ["version", "version"],
    ["featuresmissing", "plugins_hooks_apps"], ["featuresduplicate", "plugins_hooks_apps"], ["featuresmalformed", "plugins_hooks_apps"], ["apps", "plugins_hooks_apps"],
    ["collision", "mcp_inventory"], ["drift", "mcp_inventory"], ["transport", "mcp_inventory"], ["tools", "mcp_inventory"], ["hubcommand", "mcp_inventory"],
    ["sandbox", "sandbox_proof"], ["glob", "sandbox_proof"], ["core", "sandbox_proof"], ["host", "sandbox_proof"],
    ["catalogoverflow", "sandbox_proof"],
  ];
  for (const [mode, cause] of cases) {
    const refused = await refusalOf(mode);
    expect(refused, mode).toHaveProperty("unavailable");
    expect(refused.causeClass, mode).toBe(cause);
  }
});

test("#722 an unusable credential root is the credential_root class, with the path class only", async () => {
  const previous = process.env.DOCKER_CONFIG;
  try {
    const f = fixture();
    try {
      process.env.DOCKER_CONFIG = join(f.root, "docker[unsupported]");
      const refused = (await codexReviewerBackend.prepare(f.ctx)) as Refused;
      expect(refused.causeClass).toBe("credential_root");
      expect(refused.detail).toContain("$DOCKER_CONFIG");
      expect(refused.detail).not.toContain(f.root);
      expect(refused.unavailable).not.toContain(f.root);
    } finally { f.close(); }
  } finally { if (previous === undefined) delete process.env.DOCKER_CONFIG; else process.env.DOCKER_CONFIG = previous; }
});

test("#722 a proof command that never answers is the timeout class, an abort is not", async () => {
  const f = fixture("hang");
  try {
    // The fake blocks every metadata call after --version; the 2 s per-command cap ends it.
    const started = performance.now();
    const refused = (await codexReviewerBackend.prepare(f.ctx)) as Refused;
    expect(refused.causeClass).toBe("timeout");
    expect(performance.now() - started).toBeLessThan(6000);
  } finally { f.close(); }
  const aborted = fixture("abort"), controller = new AbortController();
  try {
    const pending = codexReviewerBackend.prepare({ ...aborted.ctx, signal: controller.signal }) as Promise<Refused>;
    setTimeout(() => controller.abort(), 150);
    expect((await pending).causeClass).not.toBe("timeout");
  } finally { aborted.close(); }
});

test("#722 a binary that cannot be bound or an unreadable executable is the binary class", async () => {
  const f = fixture();
  try {
    const refused = (await codexReviewerBackend.prepare({ ...f.ctx, command: [join(f.root, "no-such-codex")] })) as Refused;
    expect(refused.causeClass).toBe("binary");
    expect(refused.unavailable).not.toContain(f.root);
  } finally { f.close(); }
});

test("#722 the reason text for every class is a fixed sentence with no path, version output or token", async () => {
  const { REVIEWER_CAUSE_CLASSES, reviewerUnavailableReason } = await import("../src/adapters/reviewer-print.ts");
  expect(REVIEWER_CAUSE_CLASSES).toEqual(["version", "binary", "mcp_inventory", "plugins_hooks_apps", "sandbox_proof", "credential_root", "fixture_root_denied", "timeout", "unknown"]);
  for (const cause of REVIEWER_CAUSE_CLASSES) {
    const text = reviewerUnavailableReason(cause);
    expect(text).toContain(`[cause: ${cause}]`);
    expect(text).not.toMatch(/\/Users\/|\/tmp\/|token|secret/i);
  }
  expect(reviewerUnavailableReason("credential_root", "~/.docker: a dangling link")).toContain("(~/.docker: a dangling link)");
});

test("runtime review model adds only -m to the existing isolated launch and never runs during preparation", async () => {
  const f = fixture();
  try {
    const plain = await codexReviewerBackend.prepare(f.ctx);
    const selected = await codexReviewerBackend.prepare({ ...f.ctx, modelOverride: "runtime-review-model" });
    expect("unavailable" in plain).toBe(false); expect("unavailable" in selected).toBe(false);
    if ("unavailable" in plain || "unavailable" in selected) return;
    expect(plain.args).not.toContain("-m");
    expect(selected.args.slice(selected.args.indexOf("-m"), selected.args.indexOf("-m") + 2)).toEqual(["-m", "runtime-review-model"]);
    expect(selected.args.filter(word => word !== "-m" && word !== "runtime-review-model").slice(0, 9)).toEqual(plain.args.slice(0, 9));
    expect(selected.isolation).toMatchObject({ strictMcp: true, readOnly: true, ephemeral: true });
    await plain.cleanup?.(); await selected.cleanup?.();
  } finally { f.close(); }
});

// #1493: a deny entry that contains the directory the proof makes its fixture in used to fail the proof as `sandbox_proof`, because the proof's own public
// canary sat under the denied tree. Model-free: the fake `sandbox` command records the canary path it is handed, which is where the fixture root was made.
const proofCanary = (calls: string): string => {
  const sandbox = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]).find(args => args[0] === "sandbox")!;
  return sandbox[sandbox.indexOf("proof") + 1]!;
};
async function withTemp<T>(base: string, home: string, run: () => Promise<T>): Promise<T> {
  const previous = { TMPDIR: process.env.TMPDIR, AGENTHUB_HOME: process.env.AGENTHUB_HOME };
  process.env.TMPDIR = base; process.env.AGENTHUB_HOME = home;
  try { return await run(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test("#1493 denyCoversDirectory asks what the sandbox asks: a pattern denies its own directory and everything below", () => {
  expect(denyCoversDirectory(["/a/b"], "/a/b")).toBe(true);
  expect(denyCoversDirectory(["/a/b"], "/a/b/c/d")).toBe(true);
  expect(denyCoversDirectory(["/a/b/**"], "/a/b/c")).toBe(true);
  expect(denyCoversDirectory(["/a/*"], "/a/x/y")).toBe(true);
  expect(denyCoversDirectory(["/a/b"], "/a/bc")).toBe(false);
  expect(denyCoversDirectory(["/a/b"], "/a")).toBe(false);
  expect(denyCoversDirectory(["/a/*"], "/a")).toBe(false);
  expect(denyCoversDirectory(["/x/**/*.env"], "/x/tmp")).toBe(false);
  expect(denyCoversDirectory(["/a/b[c]"], "/a/bc/z")).toBe(true);
  expect(denyCoversDirectory(["/a/b?"], "/a/bc")).toBe(true);
  expect(denyCoversDirectory([], "/a/b")).toBe(false);
  expect(denyCoversDirectory(["/a/(b"], "/a/(b/c")).toBe(true); // a regex metacharacter in a path is literal
});

test("#1493 a deny entry that contains the system temp directory moves the fixture root under the hub directory; the proof legs and markers are unchanged", async () => {
  const f = fixture(), denied = join(f.root, "denied"), home = join(f.root, "home");
  try {
    mkdirSync(join(denied, "tmp"), { recursive: true }); mkdirSync(home);
    f.ctx.privatePaths = [...f.ctx.privatePaths, denied];
    const result = await withTemp(join(denied, "tmp"), home, () => codexReviewerBackend.prepare(f.ctx));
    expect("unavailable" in result, JSON.stringify(result)).toBe(false);
    const canary = proofCanary(f.calls);
    expect(canary.startsWith(realPath(join(home, "reviewer-proof")) + "/"), canary).toBe(true);
    expect(canary.startsWith(realPath(denied))).toBe(false);
    const calls = readFileSync(f.calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    expect(calls.some(args => args[0] === "sandbox")).toBe(true);
    expect(calls.some(args => args[0] === "exec")).toBe(false);
    if (!("unavailable" in result)) await result.cleanup?.();
  } finally { f.close(); }
});

test("#1493 without such a deny entry the fixture root stays in the system temp directory", async () => {
  const f = fixture(), base = join(f.root, "base"), home = join(f.root, "home");
  try {
    mkdirSync(join(base, "tmp"), { recursive: true }); mkdirSync(home);
    const result = await withTemp(join(base, "tmp"), home, () => codexReviewerBackend.prepare(f.ctx));
    expect("unavailable" in result, JSON.stringify(result)).toBe(false);
    expect(proofCanary(f.calls).startsWith(realPath(join(base, "tmp")) + "/")).toBe(true);
    if (!("unavailable" in result)) await result.cleanup?.();
  } finally { f.close(); }
});

test("#1493 when no usable base exists the refusal is fixture_root_denied, names no entry, and nothing is created or run", async () => {
  const f = fixture(), denied = join(f.root, "secret-area-name"), home = join(denied, "hub-home");
  try {
    mkdirSync(join(denied, "tmp"), { recursive: true }); mkdirSync(home);
    f.ctx.privatePaths = [...f.ctx.privatePaths, denied];
    const refused = await withTemp(join(denied, "tmp"), home, () => codexReviewerBackend.prepare(f.ctx)) as Refused;
    expect(refused.causeClass).toBe("fixture_root_denied");
    expect(refused.unavailable).toContain("move TMPDIR or narrow the entry");
    for (const text of [refused.unavailable, refused.detail ?? ""]) { expect(text).not.toContain("secret-area-name"); expect(text).not.toContain(f.root); }
    expect(readFileSync(f.calls, "utf8")).not.toContain('["sandbox"');
    expect(readdirSync(join(denied, "tmp"))).toEqual([]);
  } finally { f.close(); }
});

test("Codex reviewer preparation and quota-home comparison use the same configured home", async () => {
  const f = fixture(), home = join(f.root, "home"), codexHome = join(f.root, "codex-home");
  const previousHome = process.env.HOME, previousCodexHome = process.env.CODEX_HOME;
  try {
    mkdirSync(home); mkdirSync(codexHome);
    process.env.HOME = home;
    process.env.CODEX_HOME = codexHome;
    const launch = await codexReviewerBackend.prepare(f.ctx);
    if ("unavailable" in launch) throw new Error(launch.unavailable);
    try {
      expect(launch.env?.HOME).toBe(home);
      expect(launch.env?.CODEX_HOME).toBe(codexHome);
      expect(compareNextCodexQuotaHome(f.ctx.peer, codexHome)).toBe("same");
      expect(compareNextCodexQuotaHome(f.ctx.peer, home)).toBe("different");
    } finally { await launch.cleanup?.(); }
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
    f.close();
  }
});

const REVIEW_HOME_TEST_TIMEOUT_MS = 10_000;
for (const configured of ["set", "blank", "missing"] as const) {
  test(`Codex reviewer launch uses the compared home and marks its active attempt (${configured})`, async () => {
    const pollUntil = performance.now() + REVIEW_HOME_TEST_TIMEOUT_MS - 1500; // Reserve the end of the test for cleanup.
    const f = fixture("capture-home"), home = join(f.root, "home"), otherHome = join(f.root, "other-home");
    const override = join(f.root, "quota-home"), capture = f.calls + ".env", stateDir = join(f.root, "state");
    let hub: Awaited<ReturnType<typeof startDaemon>> | undefined, person: ControlClient | undefined;
    const savedHome = process.env.HOME, savedCodexHome = process.env.CODEX_HOME;
    const peer = new ReviewerPrintPeer(f.ctx.peer, {
      cwd: f.cwd, command: f.ctx.command, mcpConfig: f.ctx.mcpConfig, systemPrompt: f.ctx.systemPrompt,
      watchdogMs: 5000, backend: codexReviewerBackend, verdictSince: () => false,
    });
    try {
      for (const dir of [join(home, ".codex"), join(otherHome, ".codex"), override]) mkdirSync(dir, { recursive: true });
      process.env.HOME = home;
      if (configured === "missing") delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = configured === "set" ? override : "";
      const effectiveHome = configured === "set" ? override : join(home, ".codex");
      hub = await startDaemon({ cwd: f.cwd, stateDir, controlPort: 0, codexAppPort: 0, codexProxyPort: 0,
        config: { ...DEFAULT_CONFIG, instances: { "codex-review": { kind: "codex", roles: ["reviewer"] } },
          memory: { ...DEFAULT_CONFIG.memory, enabled: false }, pi: { ...DEFAULT_CONFIG.pi, auto_start: false } } });
      person = await ControlClient.connect(stateDir, { role: "console", projectRoot: f.cwd });
      const renew = () => person!.request({ t: "budget_renew", peer: f.ctx.peer, mode: "switched", callerHome: effectiveHome });
      await peer.start();
      hub.bus.add(peer);
      expect(await renew()).toMatchObject({ ok: true, homeComparison: "same" });
      expect(peer.quotaLaunchInFlight()).toBe(false);
      expect(compareNextCodexQuotaHome(f.ctx.peer, effectiveHome)).toBe("same");
      expect(compareNextCodexQuotaHome(f.ctx.peer, join(otherHome, ".codex"))).toBe("different");
      await peer.deliver([newEnvelope(HUB, "Review fixture", {
        kind: "review", to: [f.ctx.peer], refs: { task: "21", commit: "a".repeat(40), reviewRevision: "7" },
      })], "home-proof");
      while (performance.now() < pollUntil && !await Bun.file(capture).exists()) await Bun.sleep(5);
      if (!await Bun.file(capture).exists()) throw new Error("Codex reviewer fixture did not capture the launch environment");
      const expectedCodexHome = configured === "set" ? override : configured === "blank" ? "" : undefined;
      expect(JSON.parse(readFileSync(capture, "utf8"))).toEqual({ HOME: home, ...(expectedCodexHome === undefined ? {} : { CODEX_HOME: expectedCodexHome }) });
      expect(peer.quotaLaunchInFlight()).toBe(true);
      const refused = await renew();
      expect(refused).toMatchObject({ ok: false, homes: [{ peer: f.ctx.peer, result: "unknown" }] });
      expect(JSON.stringify(refused)).not.toContain(f.root);
      writeFileSync(f.calls + ".release", "");
      while (performance.now() < pollUntil && peer.quotaLaunchInFlight()) await Bun.sleep(5);
      expect(peer.quotaLaunchInFlight()).toBe(false);
      expect(await renew()).toMatchObject({ ok: true, homeComparison: "same" });
    } finally {
      person?.close();
      await hub?.stop();
      await peer.stop();
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = savedCodexHome;
      f.close();
    }
  }, REVIEW_HOME_TEST_TIMEOUT_MS);
}
