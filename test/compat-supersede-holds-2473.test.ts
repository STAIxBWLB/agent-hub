// ponytail: probe-derived tests keep the loose typing they were written with; ceiling: no type checking here, upgrade path: type the fake GitHub rows and drop this line.
// @ts-nocheck
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts, type CompatBuildContext } from "../scripts/compat-prepare.ts";
import { GithubApiError, publicationNotes, runCompatPublisher } from "../scripts/compat-publish-run.ts";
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
const oldBranch="compat/qwen-98.0.0", groupBranch="compat/"+IDS.join("+")+"-99.0.0";
async function publish(w:W,vs="99.0.0",ids=IDS,fail:string[]=[],missing:string[]=[],vers={}) {
  return runCompatPublisher((await w.prepare(vs,fail,{},true,ids,missing,vers)).input,w.api);
}
async function legacy(w:W) {
  await publish(w,"98.0.0",["qwen"]);
  expect(w.open()).toEqual([oldBranch]);
  expect(w.api.pulls[0].body).toContain("agent-compat-publisher:v1");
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
  const files=w.api.files(p[0].head.sha);
  expect(files[manifestPath]).toBe(w.manifestText);
  expect(Object.keys(files).filter(k=>k.startsWith("docs/verification/")).sort()).toEqual(winners.map(id=>"docs/verification/2026-11-07-compat-"+id+"-99.0.0.md").sort());
  for (const id of [...IDS,"pi"]) {
    const versions=readCompatVerified(w.source,id);
    expect(readCompatVerified(files[SOURCE],id)).toEqual(winners.includes(id)?[...versions,"99.0.0"]:versions);
  }
}

const a="qwen", b="qwen-capabilities", c="qwen-dual", pair=[a,b], curr="99.0.0", next="100.0.0";
const pair99="compat/qwen+qwen-capabilities-99.0.0", a99="compat/qwen-99.0.0", b100="compat/qwen-capabilities-100.0.0";
function afterDispatch(w:W,ref:string,f:()=>void) {
  const send=w.api.request.bind(w.api);let called=0;
  w.api.request=async (m,r,v)=>{
    const answer=await send(m,r,v);
    if(m==="POST" && r.endsWith("/dispatches") && v.ref===ref){called++;f()}
    return answer;
  };
  return ()=>expect(called).toBe(1);
}
const openRow=(w:W,ref:string)=>w.api.pulls.find(p=>p.head.ref===ref&&p.state==="open")!;
const carries=(w:W,id:string)=>w.api.pulls.filter(p=>p.state==="open"&&readCompatVerified(w.api.files(p.head.sha)[SOURCE],id).some(v=>v===curr||v===next)).map(p=>p.head.ref);
function log(w:W,msg:string,r:any) {
void (msg, JSON.stringify({open:w.open(),comments:w.api.comments.map(n=>n.number),a:carries(w,a),b:carries(w,b),kept:r.kept,held:r.held,reported:r.pullRequests?.map(p=>p.id),tracker:w.api.issues.map(p=>p.body.match(/### [^\n]+/g))}));
}
for(const state of ["ok","closed","edited","author","branch"])test("#2473 two old singles await one group "+state,async()=>{
 const w=world();try{
   await legacy(w);await publish(w,"97.0.0",[b]);expect(w.open()).toHaveLength(2);
   const old=w.api.pulls.map(p=>p.number);
   const observed=afterDispatch(w,pair99,()=>{ const p=openRow(w,pair99);
     if(state==="closed")p.state="closed";if(state==="edited")edit(w,pair99);
     if(state==="author")p.user.login="other";if(state==="branch")p.head.ref="other";
   });
   const r=await publish(w,curr,IDS,[c]);observed();
   if(state==="ok"){
     expect(w.open()).toEqual([pair99]);check(w,pair99,pair);
     expect(w.api.comments.map(p=>p.number).sort()).toEqual(old.sort());
   } else {
     expect(w.api.pulls.slice(0,2).map(p=>p.state)).toEqual(["open","open"]);
     expect(r.kept?.map(x=>x.number).sort()).toEqual(old.sort());
     expect(w.api.comments).toHaveLength(0);
     for(const n of old)expect(publicationNotes(r)).toContain("Old PR #"+n+" kept open");
   }
   expect(w.api.issues[0].body).toContain("qwen-dual 99.0.0\n\nCause: proof-failed");
 }finally{w.cleanup()}
});
for(const state of ["ok","closed","edited","blocked"])test("#2473 split replacement "+state,async()=>{
 const w=world();try{
   await publish(w,curr,pair);
   if(state==="blocked"){await publish(w,next,[b]);edit(w,b100)}
   const seen=afterDispatch(w,b100,()=>{
     if(state==="closed")openRow(w,b100).state="closed";
     if(state==="edited")edit(w,b100);
   });
   const r=await publish(w,curr,[b,a,c],[c],[],{[b]:next});
   if(state!=="blocked")seen();
   log(w,"split-"+state,r);
   expect(w.api.issues.map(i=>i.body).join()).toContain("qwen-dual 99.0.0");
   if(state==="ok"){
     expect(w.api.pulls[0].state).toBe("closed");
     expect(carries(w,a)).toEqual([a99]);expect(carries(w,b)).toEqual([b100]);
     expect(w.api.comments).toHaveLength(1);
     expect(w.api.comments[0].body).toContain(a99);expect(w.api.comments[0].body).toContain(b100);
   }else{
     expect(w.api.pulls[0].state).toBe("open");expect(w.api.comments).toHaveLength(0);
     expect(r.kept).toHaveLength(1);expect(w.open()).not.toContain(a99);
   }
 }finally{w.cleanup()}
});
for(const state of ["closed","edited"])test("#2473 previously open newer member disappears during dispatch "+state,async()=>{
 const w=world();try {
  await publish(w,curr,pair);await publish(w,next,[b]);expect(w.open()).toEqual([pair99,b100]);
  const seen=afterDispatch(w,a99,()=>{if(state==="closed")openRow(w,b100).state="closed";else edit(w,b100)});
  const r=await publish(w,curr,pair);log(w,"existing-newer-"+state,r);
  if(w.open().includes(a99))seen();
  expect(carries(w,b)).toContain(pair99);
  expect(w.api.comments).toHaveLength(0);
 }finally{w.cleanup()}
});
test("#2473 interrupted previous dispatch then missing sibling does not leave a supersede without a bundle",async()=>{
 const w=world();try{
  await legacy(w);w.api.dispatchFails=true;
  await expect(publish(w,curr,pair)).rejects.toThrow();w.api.dispatchFails=false;
  expect(w.open()).toEqual([oldBranch,pair99]);expect(w.api.comments).toHaveLength(0);
  const prepared=await w.prepare(curr,[c],{},true,[a,c]);
  let r;
  try{r=await runCompatPublisher(prepared.input,w.api)}catch(e){log(w,"dangling-"+e.message,{});throw e;}
  expect(w.open()).toContain(pair99);expect(w.api.comments).toHaveLength(0);
  expect(publicationNotes(r)).toContain(b);expect(w.api.issues[0].body).toContain("qwen-dual 99.0.0");
 }finally{w.cleanup()}
});
test("#2473 equal-version merged sibling is accounted for",async()=>{
 const w=world();try{
  await publish(w,curr,pair);w.api.dispatchFails=true;
  await expect(publish(w,curr,pair,[a])).rejects.toThrow();w.api.dispatchFails=false;
  const p=openRow(w,"compat/qwen-capabilities-99.0.0");p.state="closed";p.merged_at="2026-12-27T00:00:00Z";
  const prepared=await w.prepare(curr,[],{verified:[b]},true,[a]);
  const r=await runCompatPublisher(prepared.input,w.api);
  log(w,"merged-equal",r);expect(r.held).toBeUndefined();
  expect(w.open()).toEqual([a99]);
 }finally{w.cleanup()}
});
test("#2473 multiple older groups require a later hold to invalidate earlier supersedes",async()=>{
 const w=world();try{
  await publish(w,"98.0.0",[a,c]);await publish(w,curr,pair);expect(w.open()).toHaveLength(2);
  const p=await w.prepare(curr,[],{},true,[a,c],[],{[c]:next});
  let r;try{r=await runCompatPublisher(p.input,w.api)}catch(e){log(w,"two-"+e.message,{});throw e}
  expect(r.held?.[0].members).toEqual([b]);expect(w.open()).toContain(pair99);
  expect(w.api.comments).toHaveLength(0);expect(w.api.issues[0].body).toContain("qwen 99.0.0");
 }finally{w.cleanup()}
});
test("#2473 replacement changes only between closing the first old PR and checking the second",async()=>{
 const w=world();try{
   await legacy(w);await publish(w,"97.0.0",[b]);
   const ids=w.api.pulls.map(p=>p.number);
   const send=w.api.request.bind(w.api);
   w.api.request=async(m,r,v)=>{
     const response=await send(m,r,v);
     if(m==="PATCH"&&r.endsWith("/pulls/"+ids[0])&&v.state==="closed")edit(w,pair99);
     return response;
   };
   const r=await publish(w,curr,IDS,[c]);
   expect(w.api.pulls.slice(0,2).map(x=>x.state)).toEqual(["closed","open"]);
   expect(w.api.comments.map(x=>x.number)).toEqual([ids[0]]);
   expect(r.kept?.map(x=>x.number)).toEqual([ids[1]]);
   expect(w.api.issues[0].body).toContain("qwen-dual 99.0.0");
 }finally{w.cleanup()}
});
test("#2473 explicit failed sibling still allows one smaller PR and matching issue row",async()=>{
 const w=world();try{
   await publish(w,curr,pair);await publish(w,curr,pair,[b]);
   expect(w.open()).toEqual([a99]);check(w,a99,[a]);
   expect(openRow(w,a99).body).toContain(b+": proof-failed");
   expect(w.api.issues[0].body).toContain(b+" 99.0.0\n\nCause: proof-failed.");
   expect(w.api.comments).toHaveLength(1);
 }finally{w.cleanup()}
});
test("#2473 failed close cannot duplicate an existing notice on retry",async()=>{
 const w=world();try{
   await legacy(w);w.api.closeFails=true;await expect(publish(w)).rejects.toThrow("supersede-close-refused");
   expect(w.api.comments).toHaveLength(1);expect(w.api.pulls[0].state).toBe("open");
   w.api.closeFails=false;await publish(w);
   expect(w.api.comments).toHaveLength(1);expect(w.api.pulls[0].state).toBe("closed");
   expect(w.open()).toEqual([groupBranch]);
 }finally{w.cleanup()}
});
test("#2473 real upstream unchanged acceptance flags and no skipped winner across 3 releases",async()=>{
 const w=world();try{
   await publish(w,"97.0.0",IDS);
   const r=await publish(w,curr,IDS,[],[],{[b]:next,[c]:"101.0.0"});
   expect(w.api.pulls[0].state).toBe("closed");
   expect(r.pullRequests.map(p=>p.id).sort()).toEqual(IDS);
   expect(w.api.comments).toHaveLength(1);
   for(const pr of w.api.pulls.filter(p=>p.state==="open")){
     expect(w.api.comments[0].body).toContain(pr.head.ref);
     expect(w.api.files(pr.head.sha)[manifestPath]).toBe(w.manifestText);
   }
   expect(w.open()).toHaveLength(3);
 }finally{w.cleanup()}
});
