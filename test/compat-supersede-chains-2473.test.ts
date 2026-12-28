import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts, type CompatBuildContext } from "../scripts/compat-prepare.ts";
import { publicationNotes, runCompatPublisher } from "../scripts/compat-publish-run.ts";
import type { PublishManifestEntry } from "../scripts/compat-publish.ts";
import { CompatFakeGithub as FakeGithub, FAKE_BASE as BASE, FAKE_PLUGIN as PLUGIN, FAKE_REPO as REPO, FAKE_SERVER as SERVER, FAKE_SOURCE as SOURCE } from "./helpers/compat-fake-github.ts";

// #2473 E1: the REAL output of the preparer (watch.json in, index.json and bundles out) goes into the publisher against an in-memory GitHub. Nothing is hand-built.
import {readCompatVerified} from "../scripts/compat-publish-files.ts";
import {upstreamIdentities} from "../scripts/compat-publish.ts";
import {SOURCES} from "../scripts/compat-sources.ts";
const IDS=["qwen","qwen-capabilities","qwen-dual"], UP=upstreamIdentities(SOURCES), NOTICE = "plugins/agent-hub/ROLE-NOTICE.md", DATE = "2026-11-07";
const integrity = `sha512-${Buffer.alloc(64).toString("base64")}`;
function world(deny: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "ahub-prep-pub-")); chmodSync(root, 0o700);
  const api = new FakeGithub(), source = readFileSync(new URL("../src/adapters/compat.ts", import.meta.url), "utf8");
  const entry: PublishManifestEntry = { receipt: "docs/verification/2026-11-07-fixture.md", runnerOS: ["macos"], nativePlatform: "macos-arm64", autoAdmit: true,
    install: { method: "npm-exact" }, legs: [{ id: "identity", category: "macos-runner", runnerOS: ["macos"], requiredForAdmission: true }] };
  const manifestText = JSON.stringify({ schemaVersion: 1, entries: Object.fromEntries([...IDS,"pi"].map(id=>[id,{...entry,autoAdmit:!deny.includes(id)}])) });
  const files: Record<string, string> = { [SOURCE]: source, [SERVER]: "// original bundle\n", [PLUGIN]: JSON.stringify({ name: "agent-hub", version: "0.34.1" }), [NOTICE]: "notice\n",
    "package.json": JSON.stringify({ version: "0.34.1" }), "scripts/compat-receipts/manifest.json": manifestText };
  api.addCommit(BASE, files); api.refs.set("main", BASE);
  const put = (file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode: 0o644 }); };
  for (const [file, text] of Object.entries(files)) put(file, text);
  put(".bun-version", "1.4.2\n");
  const summary = (id: string, version: string, pass: boolean) => ({ schemaVersion: 1, id, version, procedureReceipt: entry.receipt, runnerOS: "macos", architecture: "arm64", generatedAt: `${DATE}T00:00:00.000Z`,
    bounds: { totalMs: 100, legMs: 50, cleanupMs: 10, outputMs: 10 }, elapsedMs: 1, ownedStopConfirmed: true, processCleanup: "unproven", processCleanupReason: "",
    containment: "disposable-runner-lifetime", autoAdmit: true, eligible: false, outcome: pass ? "pass" : "fail", artifact: { method: "npm-exact", integrity }, integrity,
    installation: { status: "pass", cause: "ok", reason: "", nextStep: "" }, legs: [{ id: "identity", category: "macos-runner", requiredForAdmission: true, status: pass ? "pass" : "fail", cause: pass ? "ok" : "proof-failed", reason: "", nextStep: "" }] });
  let round = 0;
  /** Prepares like the workflow does: the watcher's state for the live PRs, written to watch.json, then the real preparer; returns the prepared directory. */
  async function prepare(version: string, failing: string[] = [], extra: Record<string, unknown> = {}, useLiveState = true, pick=IDS, missing: string[]=[], versions: Record<string,string>={}) {
    round++; const dir = join(root, `round-${round}`), summaries = join(dir, "receipts"), out = join(dir, "prepared"), watchFile = join(dir, "watch.json");
    mkdirSync(summaries, { recursive: true });
    const ahead = pick.map(id => ({ id, version:versions[id] ?? version }));
    const state = useLiveState ? await publisherState(REPO, async (url: string) => ({ json: async () => /[?&]page=1\b/.test(url) ? api.pulls.filter(p => /state=open/.test(url) ? p.state === "open" : /state=all/.test(url) ? true : p.state !== "open") : [] })) : undefined;
    writeFileSync(watchFile, JSON.stringify({ schemaVersion: 1, code: 3, report: "Published agent CLI versions ahead of their verified set (`src/adapters/compat.ts`).\n", ahead, verified: [], matrix: { include: [] },
      ...(state?.open.length ? { openPulls: state.open } : {}), ...(state && !state.complete ? { openPullsUnknown: true } : {}), ...extra }));
    for (const {id,version} of ahead) { if (missing.includes(id)) continue; const d = join(summaries, `compat-receipt-${id}-${version}`); mkdirSync(d); writeFileSync(join(d, "summary.json"), JSON.stringify(summary(id, version, !failing.includes(id)))); }
    const build = async (_: CompatBuildContext) => { writeFileSync(join(root, SERVER), "// fake build\n"); writeFileSync(join(root, PLUGIN), JSON.stringify({ name: "agent-hub", version: "0.34.1" })); writeFileSync(join(root, NOTICE), "generated\n"); };
    const prepared = await prepareCompatArtifacts({ root, out, watchFile, summariesDir: summaries, sourceBaseSha: BASE, date: DATE }, { head: () => BASE, build, upstreams: UP });
    return { prepared, input: { preparedDir: out, repository: REPO, sourceBaseSha: BASE, dryRun: false } };
  }
  const open = () => api.pulls.filter(p => p.state === "open").map(p => p.head.ref);
  return { api, prepare, open, source, manifestText, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}


type W=ReturnType<typeof world>;
const manifestPath="scripts/compat-receipts/manifest.json";
const groupBranch="compat/"+IDS.join("+")+"-99.0.0";
async function publish(w:W,vs="99.0.0",ids=IDS,fail:string[]=[],missing:string[]=[],vers={}) {
  return runCompatPublisher((await w.prepare(vs,fail,{},true,ids,missing,vers)).input,w.api);
}
function edit(w:W,ref:string) {
  const pr=w.api.pulls.find(p=>p.head.ref===ref && p.state==="open")!;
  const moved=w.api.token();
  w.api.addCommit(moved,{...w.api.files(pr.head.sha), [SOURCE]:w.source},[pr.head.sha]);
  w.api.refs.set(ref,moved); pr.head.sha=moved;
}
function check(w:W,ref:string,winners:string[]) {
  const p=w.api.pulls.filter(row=>row.state==="open" && row.head.ref===ref);
  expect(p.length).toBe(1);
  const files=w.api.files(p[0]!.head.sha);
  expect(files[manifestPath]).toBe(w.manifestText);
  expect(Object.keys(files).filter(k=>k.startsWith("docs/verification/")).sort()).toEqual(winners.map(id=>"docs/verification/2026-11-07-compat-"+id+"-99.0.0.md").sort());
  for (const id of [...IDS,"pi"]) {
    const versions=readCompatVerified(w.source,id);
    expect(readCompatVerified(files[SOURCE]!,id)).toEqual(winners.includes(id)?[...versions,"99.0.0"]:versions);
  }
}

const a="qwen", b="qwen-capabilities", c="qwen-dual", pair=[a,b], curr="99.0.0", next="100.0.0";
const pair99="compat/qwen+qwen-capabilities-99.0.0", a99="compat/qwen-99.0.0", b100="compat/qwen-capabilities-100.0.0";
function afterDispatch(w:W,ref:string,f:()=>void) {
  const send=w.api.request.bind(w.api);let called=0;
  w.api.request=async (m,r,v)=>{
    const answer=await send(m,r,v);
    if(m==="POST" && r.endsWith("/dispatches") && (v as {ref: string}).ref===ref){called++;f()}
    return answer;
  };
  return ()=>expect(called).toBe(1);
}
const openRow=(w:W,ref:string)=>w.api.pulls.find(p=>p.head.ref===ref&&p.state==="open")!;

const low="98.0.0",ab98="compat/qwen+qwen-capabilities-98.0.0",bc99="compat/qwen-capabilities+qwen-dual-99.0.0";
const a98="compat/qwen-98.0.0",b99="compat/qwen-capabilities-99.0.0",c100="compat/qwen-dual-100.0.0";
const dispatch=(w:W,start:number)=>w.api.writes.slice(start).filter(m=>m.route.endsWith("/dispatches")).map(m=>(m.body as { ref: string }).ref);
async function chain(w:W) {
 await publish(w,low,[a,b]);await publish(w,curr,[b,c]);
 expect(w.open()).toEqual([ab98,bc99]);expect(w.api.comments).toHaveLength(0);
}
function member(w:W,id:string,version:string) {
 return w.api.pulls.filter(p=>p.state==="open"&&readCompatVerified(w.api.files(p.head.sha)[SOURCE]!,id).includes(version)).map(p=>p.head.ref);
}
const orders=[[a,b,c],[a,c,b],[b,a,c],[b,c,a],[c,a,b],[c,b,a]];
for(const mode of ["ok","preblocked","closed","edited","unknown"]) for(const [i,order] of orders.entries()) {
 test("#2473 chain "+mode+" "+i,async()=>{
  const w=world();try {
    await chain(w);
    if(mode==="preblocked"){await publish(w,next,[c]);edit(w,c100);}
    const observed=afterDispatch(w,c100,()=>{
      if(mode==="closed")openRow(w,c100).state="closed";
      if(mode==="edited")edit(w,c100);
    });
    const r=await publish(w,low,mode==="unknown"?order.filter(id=>id!==c):order,[],[],{[b]:curr,[c]:next});
    if(mode!=="preblocked"&&mode!=="unknown")observed();
    for(const pr of w.api.pulls)expect(w.api.files(pr.head.sha)[manifestPath]).toBe(w.manifestText);
    if(mode==="ok"){
      expect(w.open().sort()).toEqual([a98,b99,c100].sort());
      expect(w.api.comments).toHaveLength(2);expect(new Set(w.api.comments.map(p=>p.number)).size).toBe(2);
    } else {
      expect(member(w,a,low)).toHaveLength(1);
      expect(member(w,b,curr)).toHaveLength(1);
      expect(w.open()).toContain(ab98);expect(w.open()).toContain(bc99);
      expect(w.api.comments).toHaveLength(0);
      expect(w.open()).not.toContain(a98);expect(w.open()).not.toContain(b99);
      expect(publicationNotes(r)).toContain("kept open");
    }
  }finally{w.cleanup()}
 });
}
for(const mode of ["closed","edited","preblocked","ok"])test("#2473 two existing carriers "+mode,async()=>{
 const w=world();try{
  await publish(w,curr,IDS);await publish(w,next,[b]);await publish(w,"101.0.0",[c]);
  expect(w.open()).toHaveLength(3);
  const carrier=openRow(w,b100);const newest="compat/qwen-dual-101.0.0";
  if(mode==="preblocked")edit(w,newest);
  const old=w.api.pulls[0]!;
  const send=w.api.request.bind(w.api);let changed=false,liveReads=0;
  w.api.request=async(m,r,v)=>{
    const value=await send(m,r,v);
    if(m==="GET"&&r.endsWith("/pulls/"+carrier.number)){
      liveReads++;
      if(!changed&&mode==="closed"){openRow(w,newest).state="closed";changed=true;}
      if(!changed&&mode==="edited"){edit(w,newest);changed=true;}
    }
    return value;
  };
  const result=await publish(w,curr,IDS,[],[],mode==="preblocked"?{[c]:"101.0.0"}:{});
  if(mode==="ok"){
    expect(old.state).toBe("closed");expect(w.api.comments).toHaveLength(1);
    expect(member(w,a,curr)).toEqual([a99]);expect(w.open().sort()).toEqual([a99,b100,newest].sort());
  } else {
    if(mode!=="preblocked"){expect(changed).toBe(true);expect(liveReads).toBeGreaterThan(0)}
    expect(old.state).toBe("open");expect(w.api.comments).toHaveLength(0);
    expect(member(w,a,curr)).toEqual([groupBranch]);expect(w.open()).not.toContain(a99);
    expect(publicationNotes(result)).toContain("kept open");
  }
 }finally{w.cleanup()}
});
test("#2473 independent release still publishes and tracker lists the failed id while a group is held",async()=>{
 const w=world();try{
   await publish(w,curr,pair);const r=await publish(w,curr,[a,c,"pi"],[c]);
   expect(w.open().sort()).toEqual([pair99,"compat/pi-99.0.0"].sort());check(w,"compat/pi-99.0.0",["pi"]);
   expect(w.api.comments).toHaveLength(0);expect(r.held?.[0]?.members).toEqual([b]);
   expect(w.api.issues[0]!.body).toContain("qwen-dual 99.0.0\n\nCause: proof-failed.");
   expect(publicationNotes(r)).toContain(b);
 }finally{w.cleanup()}
});
test("#2473 group failed member does not admit a disabled id via a claimed pass",async()=>{
 const w=world([b]);try{
   const r=await publish(w,curr,IDS,[c]);check(w,a99,[a]);
   expect(r.pullRequests.map(p=>p.id)).toEqual([a]);
   for(const [id,why] of [[b,"policy"],[c,"proof-failed"]]){
    expect(w.api.pulls[0]!.body).toContain(id+": "+why);
    expect(w.api.issues[0]!.body).toContain(id+" 99.0.0\n\nCause: "+why+".");
   }
 }finally{w.cleanup()}
});
// Real qwen observation order is capabilities, qwen, dual. Two published versions are seen in one run.
for (const mode of ["closed","edited","ok"])test("#2473 one replacement is newer for one old PR and same for another "+mode,async()=>{
 const w=world();try{
   const order=[b,a,c], newest="compat/qwen+qwen-dual-100.0.0";
   await publish(w,low,order,[a]);await publish(w,curr,order,[c]);
   expect(w.open().sort()).toEqual([pair99,"compat/qwen-capabilities+qwen-dual-98.0.0"].sort());
   const first=w.api.writes.length;
   const seen=afterDispatch(w,newest,()=>{
     if(mode==="closed")openRow(w,newest).state="closed";
     if(mode==="edited")edit(w,newest);
   });
   const r=await publish(w,next,order,[],[],{[b]:curr});seen();
   if(mode==="ok"){
     expect(w.open().sort()).toEqual([newest,b99].sort());expect(w.api.comments).toHaveLength(2);
   }else{
     expect(w.api.comments).toHaveLength(0);expect(r.kept).toHaveLength(2);
     expect(member(w,b,curr)).toEqual([pair99]);
     expect(dispatch(w,first)).toEqual([newest]);
   }
 }finally{w.cleanup()}
});

test("#2473 validation keeps a legacy single intact before its group replacement", async () => {
  const w = world();
  try {
    await publish(w, low, [a]);
    expect(w.open()).toEqual([a98]);
    expect(w.api.pulls[0]!.body).toContain("agent-compat-publisher:v1");
    const { input } = await w.prepare(curr, [], {}, true, pair);
    const before = w.api.writes.length;
    await runCompatPublisher({ ...input, validateOnly: true }, w.api);
    expect(w.api.writes).toHaveLength(before);
    await runCompatPublisher(input, w.api);
    expect(w.open()).toEqual([pair99]);
    expect(w.api.comments).toHaveLength(1);
  } finally { w.cleanup(); }
});
