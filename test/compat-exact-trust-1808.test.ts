import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpPeer } from "../src/adapters/acp.ts";
import { assessVersion, KIMI_SETTER_VERSION, readTrust, trustFile, writeTrust } from "../src/adapters/compat.ts";
import { ADAPTERS } from "../src/adapters/registry.ts";
import { InstructionReceipts, instructionHash, type PendingInstruction } from "../src/hub/instruction-receipt.ts";
import { realPath } from "../src/hub/project.ts";

// #1808 T1: the Kimi setter version and the instruction receipt versions are exact. A person's trust record, which widens a gated launch, must not reach either real check.
// Each test writes trust records into an isolated hub home (the file `ahub agents trust` writes) and drives the production check, never a constant.
const dirs: string[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0).reverse()) await stop(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = (name: string) => { const dir = realPath(mkdtempSync(join(tmpdir(), name))); dirs.push(dir); return dir; };

test("a trust record for an untested Kimi version does not admit the model setter", async () => {
  const home = scratch("ahub-trust-setter-");
  const untested = "99.0.0";
  // The same record `ahub agents trust` writes, for every Kimi gate id a person could trust.
  for (const id of ["kimi-review", "kimi-tui"] as const) writeTrust(id, untested, false, trustFile(home));
  expect(readTrust(trustFile(home)).map(row => row.version)).toEqual([untested, untested]);
  expect(assessVersion("kimi-review", untested, readTrust(trustFile(home)))).toMatchObject({ ok: true, state: "trusted" });
  const policy = ADAPTERS.find(definition => definition.kind === "kimi")!.modelOverride!.acp!;
  expect(policy.version).toBe(KIMI_SETTER_VERSION);
  // A fake native ACP agent that identifies as Kimi at the untested version: the real AcpPeer.modelAdmitted() must refuse it, trust file or not.
  const script = join(home, "agent.ts");
  writeFileSync(script, `import {createInterface} from 'node:readline';
const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const models=[{value:'A',name:'A'},{value:'B',name:'B'}];
createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1,agentInfo:{name:'Kimi Code CLI',version:${JSON.stringify(untested)}}}});
else if(m.method==='session/new')send({jsonrpc:'2.0',id:m.id,result:{sessionId:'s',configOptions:[{id:'model',type:'select',currentValue:'A',options:models}]}});
else if(m.id!==undefined)send({jsonrpc:'2.0',id:m.id,result:{}});});
`);
  const peer = new AcpPeer("fixture", { cmd: [process.execPath, script], cwd: home, env: { HOME: home, AGENTHUB_HOME: home }, modelPolicy: policy, modelTrustFile: trustFile(home) });
  cleanup.push(() => peer.stop());
  await peer.start();
  expect(peer.modelOverrideState.available).toBe(false);
  expect(peer.acceptsModelOverride("B")).toBe(false);
  // Control: the exact receipted version is admitted by the same peer, so the refusal above is the version and not the fixture.
  const exact = join(home, "exact.ts");
  writeFileSync(exact, (await Bun.file(script).text()).replace(JSON.stringify(untested), JSON.stringify(KIMI_SETTER_VERSION)));
  const ok = new AcpPeer("fixture-exact", { cmd: [process.execPath, exact], cwd: home, env: { HOME: home, AGENTHUB_HOME: home }, modelPolicy: policy, modelTrustFile: join(home, "no-trust.json") });
  cleanup.push(() => ok.stop());
  await ok.start();
  expect(ok.modelOverrideState.available).toBe(true);
});

test("a trust record for an untested Claude version does not confirm an instruction receipt", async () => {
  const dir = scratch("ahub-trust-instruction-");
  const untested = "2.1.330";
  // The hub reads the person's trust record from its hub home, so the isolated home is the one the production code would read.
  const previous = process.env.AGENTHUB_HOME;
  process.env.AGENTHUB_HOME = dir;
  cleanup.push(() => { if (previous === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previous; });
  writeTrust("claude-implementer", untested, false, trustFile(dir));
  expect(trustFile()).toBe(trustFile(dir));
  expect(assessVersion("claude-implementer", untested, readTrust(trustFile(dir)))).toMatchObject({ ok: true, state: "trusted" });
  const session = "ff2b6675-873c-4a2d-963e-8d6eb5fcc439", promptId = "d1d605d8-a169-413b-8da2-6bffe44e028d", recordId = "3004bef3-8884-4e54-bbf2-c5c760a52097";
  const start = Date.parse("2026-11-22T00:00:00.000Z");
  const home = join(dir, "home"), cwd = join(dir, "work"); mkdirSync(home); mkdirSync(cwd);
  const project = join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")); mkdirSync(project, { recursive: true });
  const transcript = join(project, `${session}.jsonl`);
  const store = new InstructionReceipts(join(dir, "hub.db"), async (asked, peer) => ({ session: asked, peer, home, cwd, transcript }), () => start + 10);
  try {
    const pending: PendingInstruction = { session, promptId, transcript, home, cwd, project: cwd, peer: "claude", hash: instructionHash("show   status") };
    const record = (version: string) => ({ type: "user", uuid: recordId, sessionId: session, promptId, version, timestamp: new Date(start + 1).toISOString(), cwd, isSidechain: false, origin: { kind: "human" },
      message: { role: "user", content: "<command-message>agent-hub:ahub</command-message>\n<command-name>/agent-hub:ahub</command-name>\n<command-args>show   status</command-args>" } });
    expect(store.pending(pending, start)).toBe(true);
    writeFileSync(transcript, JSON.stringify(record(untested)) + "\n");
    expect(await store.forPeer("claude").confirmReceipt(session, start + 1)).toBeUndefined();
    // Control: the same record at a probed version confirms, so the refusal above is the version.
    writeFileSync(transcript, JSON.stringify(record("2.1.329")) + "\n");
    expect(await store.forPeer("claude").confirmReceipt(session, start + 1)).toMatchObject({ session, args: "show   status" });
  } finally { store.close(); }
});
