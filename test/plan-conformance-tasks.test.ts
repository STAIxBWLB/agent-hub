import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/hub/board.ts";
import { Bus } from "../src/hub/bus.ts";
import { Tasks, type TasksDeps } from "../src/hub/tasks.ts";
import { loadRouting } from "../src/hub/routing.ts";
import { sdlcConfig } from "../src/hub/sdlc.ts";
import { DepartureGrantEnded } from "../src/hub/plan-departure.ts";
import { sdlcMessage } from "../src/hub/control/sdlc-messages.ts";
import type { ControlMessage, DaemonScope } from "../src/hub/control/scope.ts";
const A = "a".repeat(40), B = "b".repeat(40), closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });
function rig(mode: "off" | "advise" | "enforce" = "enforce", roles?: TasksDeps["roles"], rostered?: (by: string) => boolean) {
 const cwd=mkdtempSync(join(tmpdir(),"ahub-plan-conformance-")),board=new Board(join(cwd,"hub.db")),bus=new Bus({batchMs:0,rostered}), routing=loadRouting(cwd);
 const state={mode,head:A,paths:["src/a.ts","src/extra.ts"],complete:true,changeType:"MODIFIED",queueList:false, calls:[] as string[][],gate:undefined as Promise<void>|undefined};
 const deps: TasksDeps={cwd,roles,project:"fixture",repository:"o/r",board,bus,routing:()=>routing,notify:()=>{},sdlc:{config:()=>sdlcConfig({mode:state.mode,required_checks:["gate"]}),gh:async args=>{
 state.calls.push(args); await state.gate;
 if(state.queueList && args[0]==="pr" && args[1]==="list")return {code:0,stdout:JSON.stringify([{number:2,headRefOid:state.head,baseRefName:"main",baseRefOid:A}])};
 const issueArg=args.find(arg=>arg.startsWith("issue="));
 return {code:0,stdout:JSON.stringify(args[0]==="pr"?{headRefOid:state.head,state:"OPEN",reviewDecision:"APPROVED",reviewRequests:[],statusCheckRollup:[{name:"gate",conclusion:"SUCCESS"}],files:state.paths.map(path=>({path,changeType:state.changeType})),changedFiles:state.paths.length+(state.complete?0:1)}:{data:{repository:{pullRequest:{headRefOid:state.head,reviewThreads:{nodes:[],pageInfo:{hasNextPage:false}}},...(issueArg?{issue:{number:Number(issueArg.split("=")[1]),labels:{nodes:[],pageInfo:{hasNextPage:false}}}}:{})}}})};
 }}};
 const tasks=new Tasks(deps);
 const row=board.propose("user",{title:"conformance",class:"implement",plan:{paths:["src/a.ts","src/untouched.ts"]}});
 board.update(row.id,"user","accepted",{state:"in_progress",owner:"codex",reviewer:"claude"});
 board.update(row.id,"codex","done",{state:"in_review",refs:{commit:A},sdlc:{stage:"review",repo:"o/r",issue:1,pr:2,localHead:A,localResult:"passed"}});
 closes.push(()=>{bus.closeJournal();board.close();rmSync(cwd,{recursive:true,force:true});}); return {cwd,board,bus,tasks,deps,state,id:row.id};
}
test("S2 enforce refuses outside paths before verdict effects; amendment permits approval",async()=>{
 const r=rig(),before=r.board.get(r.id);
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan.*conformance|outside.*plan/i);
 expect(r.board.get(r.id)).toEqual(before);
 await r.tasks.review("user",r.id,"changes_requested","amend the plan");
 r.state.mode="off"; await r.tasks.acceptReviewed("codex",r.id,{paths:["src/"]}); r.state.mode="enforce";
 r.board.update(r.id,"codex","done",{state:"in_review"});
 expect((await r.tasks.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");
 expect(r.state.calls.flat().join(" ")).not.toMatch(/\bpatch\b|\bbody\b/);
});
test("S2 status reports outside and untouched; incomplete file readback is unknown",async()=>{
 const r=rig(); const report=await r.tasks.lifecycleStatus(r.id);
 expect((report as any).planConformance).toMatchObject({state:"departure",outside:["src/extra.ts"],untouched:["src/untouched.ts"]});
 r.state.complete=false;
 expect((await r.tasks.lifecycleStatus(r.id) as any).planConformance.state).toBe("unknown");
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan.*unknown/i);
});
test("S2 person acceptance is head plan link and full-inventory bound, agents cannot forge it",async()=>{
 const r=rig(); const accept=(by:string,head=A)=> (r.tasks as any).acceptPlanDeparture(by,r.id,head,"bounded exception");
 await expect(accept("claude")).rejects.toThrow(/person|console/i);
 await accept("user");
 r.state.paths.push("src/later.ts");
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan/i);
 r.state.paths.pop(); r.board.update(r.id,"codex","accepted",{plan:{paths:["src/a.ts"]}});
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan/i);
 await accept("user");
 expect((await r.tasks.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");
});
test("S2 acceptance refuses a wrong head or incomplete inventory before writes",async()=>{
 const r=rig(),before=r.board.get(r.id),accept=()=> (r.tasks as any).acceptPlanDeparture("user",r.id,B,"bounded exception");
 await expect(accept()).rejects.toThrow(/head/i); expect(r.board.get(r.id)).toEqual(before);
 r.state.complete=false;
 await expect((r.tasks as any).acceptPlanDeparture("user",r.id,A,"bounded exception")).rejects.toThrow(/unknown|complete/i);
 expect(r.board.get(r.id)).toEqual(before);
});
test("S2 advise reports departure but off adds no conformance gate",async()=>{
 for(const mode of ["advise","off"] as const){const r=rig(mode);expect((await r.tasks.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");}
});
test("S2 plan mutation during awaited approval cannot use stale coverage",async()=>{
 const r=rig();r.state.paths=["src/a.ts"];let release!:()=>void;r.state.gate=new Promise<void>(resolve=>{release=resolve});
 const pending=r.tasks.review("user",r.id,"approved",undefined,undefined,A).then(value=>({value}),error=>({error}));
 for(let i=0;i<30&&!r.state.calls.length;i++)await new Promise(resolve=>setImmediate(resolve));expect(r.state.calls.length).toBeGreaterThan(0);
 r.board.update(r.id,"codex","accepted",{plan:{paths:["elsewhere.ts"]}});release();const result=await pending;expect("error" in result && result.error.message).toMatch(/changed|identity/i);expect(r.board.get(r.id)?.state).toBe("in_review");
});
test("S2 host plan revisions and first observed push survive accepted plan changes",async()=>{
 const r=rig();const initial=await r.tasks.lifecycleStatus(r.id) as any;
 expect(initial.planConformance).toMatchObject({revisionsAfterFirstObservedPush:0,earlierPushes:"unknown"});
 const row=r.board.get(r.id)!;r.board.update(r.id,"codex","accepted",{plan:{...row.plan,paths:["src/"]}});
 expect((await r.tasks.lifecycleStatus(r.id) as any).planConformance.revisionsAfterFirstObservedPush).toBe(1);
 expect(r.board.get(r.id)?.history.some(h=>(h as any).planRevision)).toBe(true);
});

test("S2 a plan in another repository never covers identically named PR files",async()=>{
 const r=rig();r.state.paths=["src/a.ts"];
 r.board.update(r.id,"codex","accepted",{refs:{repo:"other/repository"},plan:{paths:["src/a.ts"]}});
 expect((await r.tasks.lifecycleStatus(r.id) as any).planConformance.state).toBe("unknown");
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance unknown/i);
 const report=await r.tasks.deliveryQueue("o/r");expect(report.rows.every(row=>!row.ready)).toBe(true);
});

test("S2 a changed plan cannot resurrect a departure receipt by reverting its text", async () => {
 const r=rig(),original=r.board.get(r.id)!.plan!;
 await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.board.update(r.id,"codex","accepted",{plan:{paths:["src/"]}});
 r.board.update(r.id,"codex","accepted",{plan:original});
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
});
test("S2 an observed head move away and back invalidates the previous acceptance", async () => {
 const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.state.head=B;await r.tasks.lifecycleStatus(r.id);r.state.head=A;
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
 await r.tasks.acceptPlanDeparture("user",r.id,A,"accept current inventory again");
 expect((await r.tasks.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");
});
test("S2 relinking away and back invalidates the previous acceptance", async () => {
 const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.tasks.recordLifecycle("user",r.id,{pr:3});r.tasks.recordLifecycle("user",r.id,{pr:2,localHead:A,localResult:"passed"});
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
});
test("S2 private acceptance refuses before any remote read and public view reveals only existence", async () => {
 const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"PRIVATE_REASON_CANARY");
 r.board.update(r.id,"user","private",{signals:["pii"]});r.state.calls=[];
 await expect(r.tasks.acceptPlanDeparture("user",r.id,A,"another reason")).rejects.toThrow(/private/i);
 expect(r.state.calls).toEqual([]);
 const view=r.tasks.publicView(r.board.get(r.id)!,true);
 expect(view.planDepartureAccepted).toBe(true);expect(JSON.stringify(view)).not.toContain("PRIVATE_REASON_CANARY");expect(JSON.stringify(view)).not.toContain("src/extra.ts");
});

test("S2 a positively observed inventory change cannot resurrect its old person receipt", async () => {
 const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.state.paths.push("src/new.ts");await r.tasks.lifecycleStatus(r.id);r.state.paths.pop();
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
});

test("S2 a restarted host cannot revive consent after an unpersisted refused-head observation", async () => {
 const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.state.head=B;await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow();
 r.state.head=A;const restarted=new Tasks(r.deps);
 await expect(restarted.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
 await restarted.acceptPlanDeparture("user",r.id,A,"person accepts in the new host lifetime");
 expect((await restarted.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");
});

test("S2 R1 lifecycle status reads never append history, including closed tasks", async () => {
 const r=rig(), before=r.board.get(r.id);
 await r.tasks.lifecycleStatus(r.id); await r.tasks.lifecycleStatus(r.id);
 expect(r.board.get(r.id)).toEqual(before);
 const closed=rig("advise");closed.board.update(closed.id,"user","approved",{state:"approved"});
 const saved=closed.board.get(closed.id);await closed.tasks.lifecycleStatus(closed.id);
 expect(closed.board.get(closed.id)).toEqual(saved);
});

test("S2 R1 advise transitions announce departure and unknown without refusing", async () => {
 for(const complete of [true,false]) {
  const r=rig("advise"), notices:string[]=[];r.deps.notify=notice=>{notices.push(notice);};r.state.complete=complete;
  expect((await r.tasks.review("user",r.id,"approved",undefined,undefined,A)).state).toBe("approved");
  expect(notices.some(notice=>notice.includes(complete?"changed files outside the plan":"plan conformance unknown"))).toBe(true);
 }
});

test("S2 R1 off-mode plans do not create content revision or observation metadata", async () => {
 const r=rig("off");r.board.update(r.id,"user","approved",{state:"approved"});
 const task=await r.tasks.propose("user",{title:"off-mode plan",class:"test",owner:"codex",plan:{paths:["src/a.ts"]}});
 r.board.update(task.id,"user","assigned",{owner:"codex"});
 const accepted=r.tasks.accept("codex",task.id,{paths:["src/extra.ts"]});
 expect(accepted.history.some(entry=>entry.planRevision || entry.planObservation)).toBe(false);
 const before=r.board.get(task.id);expect((await r.tasks.lifecycleStatus(task.id) as any).planConformance).toBeUndefined();
 expect(r.board.get(task.id)).toEqual(before);
});

test("S2 R1 status during an approval readback cannot perturb its history fence", async () => {
 const r=rig();r.state.paths=["src/a.ts"];
 let release!:()=>void;r.state.gate=new Promise<void>(resolve=>{release=resolve;});
 const pending=r.tasks.review("user",r.id,"approved",undefined,undefined,A).then(value=>({value}),error=>({error}));
 for(let i=0;i<30&&!r.state.calls.length;i++)await new Promise(resolve=>setImmediate(resolve));
 expect(r.state.calls.length).toBeGreaterThan(0);
 r.state.gate=undefined;
 try {await r.tasks.lifecycleStatus(r.id);} finally {release();}
 const result=await pending;expect("value" in result && result.value.state).toBe("approved");
});

test("S2 R1 off-mode plan edits cannot revive an earlier departure consent by reverting", async () => {
 const r=rig(), original=r.board.get(r.id)!.plan!;
 await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
 r.state.mode="off";
 r.board.update(r.id,"codex","accepted",{plan:{paths:["src/"]}});
 r.board.update(r.id,"codex","accepted",{plan:original});
 r.state.mode="enforce";
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
});

test("S2 R1 a status observation persists only on the next review transition", async () => {
 const r=rig();await r.tasks.lifecycleStatus(r.id);
 expect(r.board.get(r.id)!.history.some(entry=>entry.planObservation)).toBe(false);
 r.board.update(r.id,"codex","accepted",{plan:{paths:["src/"]}});
 const saved=await r.tasks.review("user",r.id,"approved",undefined,undefined,A);
 expect(saved.history.find(entry=>entry.planObservation)?.planObservation?.revision).toBe(1);
 expect((await r.tasks.lifecycleStatus(r.id) as any).planConformance.revisionsAfterFirstObservedPush).toBe(1);
});

test("S2 R1 off-mode queue read captures no S2 head or revision", async () => {
 const r=rig("off");r.state.queueList=true;
 const before=r.board.get(r.id), report=await r.tasks.deliveryQueue("o/r");
 expect(report.rows[0]?.head).toBe(A);expect(report.rows[0]?.planConformance).toBeUndefined();
 expect((r.tasks as any).observedPlans.size).toBe(0);expect((r.tasks as any).planReads.size).toBe(0);
 expect(r.board.get(r.id)).toEqual(before);
});

for(const changeType of ["RENAMED","COPIED"])test(`S2 R1 ${changeType} refuses both approval and departure acceptance before writes`, async () => {
 const r=rig();r.state.changeType=changeType;const before=r.board.get(r.id);
 await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance unknown/i);
 await expect(r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure")).rejects.toThrow(/inventory unknown/i);
 expect(r.board.get(r.id)).toEqual(before);
});

 test("S2 connector unknown repository mapping cannot create departure consent", async () => {
  const r=rig();r.board.update(r.id,"codex","refs corrected",{refs:{repo:"other/repository"}});
  const before=r.board.get(r.id);
  await expect(r.tasks.acceptPlanDeparture("user",r.id,A,"unknown scope must not authorize future work")).rejects.toThrow(/departure|unknown/i);
  expect(r.board.get(r.id)).toEqual(before);
  r.board.update(r.id,"codex","refs corrected",{refs:{repo:"o/r"}});
  await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
 });
 test("S2 connector covered plans cannot mint departure consent", async () => {
  const r=rig();r.state.paths=["src/a.ts"];
  const before=r.board.get(r.id);
  await expect(r.tasks.acceptPlanDeparture("user",r.id,A,"no actual departure")).rejects.toThrow(/departure/i);
  expect(r.board.get(r.id)).toEqual(before);
 });
 test("S2 connector scope-only refs changes invalidate consent without a plan revision", async () => {
  const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
  const before=r.board.get(r.id)!, revision=before.history.findLast(h=>h.planRevision)?.planRevision;
  expect(before.history.findLast(h=>h.planDeparture)?.planDeparture).toHaveProperty("scope");
  r.board.update(r.id,"codex","refs corrected",{refs:{repo:"other/repository"}});
  r.board.update(r.id,"codex","refs corrected",{refs:{repo:"o/r"}});
  expect(r.board.get(r.id)!.history.findLast(h=>h.planRevision)?.planRevision).toEqual(revision);
  await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
 });
 test("S2 connector status preserves planning undo on an untouched pulled task", async () => {
  const r=rig();const row=r.board.propose("user",{title:"untouched linked backlog",class:"test",backlog:true,plan:{paths:["src/"]}});
  r.board.update(row.id,"user","lifecycle",{sdlc:{stage:"review",repo:"o/r",pr:2}});
  const pulled=r.board.pullPlanned(row.id,"user","codex",0,"ready");
  await r.tasks.lifecycleStatus(row.id);await r.tasks.lifecycleStatus(row.id);
  expect(r.board.get(row.id)).toEqual(pulled);
  expect((await r.tasks.undoPlanning("user",row.id,1)).state).toBe("backlog");
 });
 test("S2 connector persisted observation shares a real lifecycle edit that already fences undo", async () => {
  const r=rig();const row=r.board.propose("user",{title:"linked backlog edit",class:"test",backlog:true,plan:{paths:["src/"]}});
  r.board.update(row.id,"user","lifecycle",{sdlc:{stage:"review",repo:"o/r",pr:2}});
  const pulled=r.board.pullPlanned(row.id,"user","codex",0,"ready");
  await r.tasks.lifecycleStatus(row.id);
  const edited=r.tasks.recordLifecycle("user",row.id,{localHead:B});
  expect(edited.history).toHaveLength(pulled.history.length+1);
  expect(edited.history.at(-1)?.event).toBe("lifecycle");
  expect(edited.history.at(-1)?.planObservation?.head).toBe(A);
  expect(edited.sdlc?.localHead).toBe(B);
  await expect(r.tasks.undoPlanning("user",row.id,1)).rejects.toThrow(/stale/i);
 });

 test("S2 connector persisted unbound or mismatched scopes cannot waive a departure", async () => {
  for(const scope of [undefined,"different-scope"]) {
   const r=rig();await r.tasks.acceptPlanDeparture("user",r.id,A,"bounded departure");
   const receipt=r.board.get(r.id)!.history.findLast(h=>h.planDeparture)!.planDeparture!;
   r.board.update(r.id,"user","plan departure accepted",{},"retained receipt",{planDeparture:{...receipt,scope}});
   expect((await r.tasks.lifecycleStatus(r.id)).planConformance?.accepted).toBe(false);
   r.state.queueList=true;
   expect((await r.tasks.deliveryQueue("o/r")).rows[0]?.planConformance?.[0]?.accepted).toBe(false);
   await expect(r.tasks.review("user",r.id,"approved",undefined,undefined,A)).rejects.toThrow(/plan conformance/i);
  }
 });


test("#1403 an exclusion inside a broad plan is a departure in status and queue", async () => {
 const r=rig("advise"); r.state.queueList=true; r.state.paths=["src/private/a.ts"];
 r.board.update(r.id,"codex","accepted",{plan:{paths:["src"],out_of_scope:["src/private"]}});
 expect((await r.tasks.lifecycleStatus(r.id) as any).planConformance).toMatchObject({state:"departure",outside:["src/private/a.ts"]});
 expect((await r.tasks.deliveryQueue("o/r")).rows[0]?.planConformance?.[0]).toMatchObject({state:"departure",outside:1});
});

function conductorRig() {
  const roles: Record<string, string[]> = { claude: ["conductor"] };
  const live = { roster: true, session: true, pii: false, socket: { readyState: 1 } }, turns = new Map<string, { private: boolean }>();
  const r = rig("enforce", roles, () => live.roster);
  const scope = { config: { roles }, turns, contextPii: () => live.pii,
    operationalCurrent: () => () => { if (!live.session) throw new Error("session expired"); },
    taskOpsInFlight: 0, tasks: r.tasks } as unknown as DaemonScope;
  const accept = (c: { role: string; peer?: string; toolsOwner?: string } = { role: "tools", peer: "claude" }) => new Promise<Record<string, unknown>>(reply => {
    const sock = Object.assign(live.socket, { data: c });
    sdlcMessage(scope, { sock, c, reply,
      msg: { op: "accept-departure", id: r.id, head: A, reason: "required companion" } } as unknown as ControlMessage);
  });
  return { ...r, accept, roles, live, turns };
}

test("#2309 a dedicated conductor acceptance is consumed by status and the approval gate at the same head", async () => {
  const r = conductorRig();
  expect(await r.accept()).toEqual({ ok: true });
  expect(r.board.get(r.id)!.history.at(-1)).toMatchObject({ by: "claude", event: "plan departure accepted" });
  expect(await r.tasks.lifecycleStatus(r.id)).toMatchObject({ planConformance: { state: "departure", accepted: true } });
  r.state.queueList = true;
  expect((await r.tasks.deliveryQueue("o/r")).rows[0]?.planConformance?.[0]?.accepted).toBe(true);
  expect((await r.tasks.review("user", r.id, "approved", undefined, undefined, A)).state).toBe("approved");
});

test("#2309 unchanged filenames cannot revive a conductor acceptance after head drift or restart", async () => {
  const r = conductorRig();
  expect(await r.accept()).toEqual({ ok: true });
  r.state.head = B;
  await expect(r.tasks.review("user", r.id, "approved", undefined, undefined, A)).rejects.toThrow();
  r.state.head = A;
  await expect(new Tasks(r.deps).review("user", r.id, "approved", undefined, undefined, A)).rejects.toThrow(/plan conformance/i);
});

test("#2309 revocation while reading the PR cannot authorize a conductor departure", async () => {
  const r = conductorRig(), before = r.board.get(r.id);
  const pending = Promise.withResolvers<void>();
  r.state.gate = pending.promise;
  const reply = r.accept();
  const began = r.state.calls.length;
  r.roles.claude = [];
  pending.resolve();
  expect(await reply).toMatchObject({ ok: false });
  expect(began).toBeGreaterThan(0);
  expect(r.board.get(r.id)).toEqual(before);
});

test("#2309 the console still records the person, and ordinary and delegated tools cannot accept", async () => {
  const r = conductorRig(), before = r.board.get(r.id);
  await expect(r.tasks.acceptPlanDeparture("claude", r.id, A, "no session")).rejects.toThrow(/conductor session/);
  for (const caller of [{ role: "tools", peer: "codex" }, { role: "peer", peer: "claude" },
    { role: "tools", peer: "claude", toolsOwner: "delegated" }]) {
    expect(await r.accept(caller)).toMatchObject({ ok: false });
  }
  r.turns.set("claude", { private: true });
  expect(await r.accept()).toMatchObject({ ok: false });
  expect(r.state.calls).toHaveLength(0);
  expect(r.board.get(r.id)).toEqual(before);
  expect(await r.accept({ role: "console" })).toEqual({ ok: true });
  expect(r.board.get(r.id)?.history.at(-1)?.by).toBe("user");
  expect((await r.tasks.lifecycleStatus(r.id)).planConformance?.accepted).toBe(true);
  expect((await r.tasks.review("user", r.id, "approved", undefined, undefined, A)).state).toBe("approved");
});

test("#2309 an expired grant, changed roster or private turn during the read cannot publish", async () => {
  for (const drop of ["session", "roster", "duplicate", "private", "pii", "revision"]) {
    const r = conductorRig(), pending = Promise.withResolvers<void>();
    r.state.gate = pending.promise;
    const reply = r.accept();
    expect(r.state.calls).toHaveLength(1);
    if (drop === "session") r.live.session = false;
    if (drop === "roster") r.live.roster = false;
    if (drop === "duplicate") r.roles.codex = ["conductor"];
    if (drop === "private") r.turns.set("claude", { private: true });
    if (drop === "pii") r.live.pii = true;
    if (drop === "revision") r.board.update(r.id, "codex", "accepted", { plan: { paths: ["src/b.ts"] } });
    const before = r.board.get(r.id);
    pending.resolve();
    expect(await reply).toMatchObject({ ok: false });
    expect(r.board.get(r.id)).toEqual(before);
  }
});

test("#2309 the last head read can still veto the conductor write", async () => {
  const r = conductorRig(), before = r.board.get(r.id), gh = r.deps.sdlc!.gh!;
  r.deps.sdlc!.gh = async args => {
    if (args.at(-1) === "headRefOid") r.state.head = B;
    return gh(args);
  };
  expect(await r.accept()).toMatchObject({ ok: false });
  expect(r.state.head).toBe(B);
  expect(r.board.get(r.id)).toEqual(before);
});

test("#2309 a copied receipt or a forged actor marker cannot publish or grant consent", async () => {
  const r = conductorRig();
  expect(await r.accept()).toEqual({ ok: true });
  const row = r.board.get(r.id)!, receipt = row.history.at(-1)!.planDeparture!;
  const copy = { ...receipt, conductorRun: true };
  for (const attempted of [receipt, copy]) {
    expect(() => r.board.update(r.id, "claude", "plan departure accepted", {}, "replay", { planDeparture: attempted }))
      .toThrow("plan departure acceptance is person-only");
  }
  expect(r.board.get(r.id)).toEqual(row);
  r.board.update(r.id, "user", "plan departure accepted", {}, "copied", { planDeparture: copy });
  expect((await r.tasks.lifecycleStatus(r.id)).planConformance?.accepted).toBe(false);
  await expect(r.tasks.review("user", r.id, "approved", undefined, undefined, A)).rejects.toThrow(/plan conformance/i);
});

test("#2309 observing head drift or a revoked conductor invalidates consent even after restoration", async () => {
  for (const change of ["head", "roster", "role"]) {
    const r = conductorRig();
    expect(await r.accept()).toEqual({ ok: true });
    if (change === "head") r.state.head = B;
    if (change === "roster") r.live.roster = false;
    if (change === "role") r.roles.claude = [];
    expect((await r.tasks.lifecycleStatus(r.id)).planConformance?.accepted).toBe(false);
    r.state.head = A;
    r.live.roster = true;
    r.roles.claude = ["conductor"];
    expect((await r.tasks.lifecycleStatus(r.id)).planConformance?.accepted).toBe(false);
  }
});

test("#2309 closing the original tools socket during PR readback ends the grant at the board", async () => {
  const r = conductorRig(), before = r.board.get(r.id), pending = Promise.withResolvers<void>();
  r.state.gate = pending.promise;
  const reply = r.accept();
  expect(r.state.calls).toHaveLength(1);
  r.live.socket.readyState = WebSocket.CLOSED;
  pending.resolve();
  expect(await reply).toMatchObject({ ok: false, error: "Plan departure not accepted. The conductor session or authority ended. Ask the person to run the command in a terminal." });
  expect(r.board.get(r.id)).toEqual(before);
});

test("#2309 roster loss is explained without blaming valid evidence or disclosing session errors", async () => {
  for (const cause of ["roster", "session", "evidence"]) {
    const r = conductorRig(), before = r.board.get(r.id), pending = Promise.withResolvers<void>();
    r.state.gate = pending.promise;
    const reply = r.accept();
    expect(r.state.calls).toHaveLength(1);
    if (cause === "roster") r.live.roster = false;
    if (cause === "session") r.live.session = false;
    if (cause === "evidence") r.state.complete = false;
    pending.resolve();
    expect(await reply).toEqual({ ok: false, error: cause === "evidence"
      ? "plan departure not accepted: task changed, current complete file evidence unavailable, or arguments invalid"
      : "Plan departure not accepted. The conductor session or authority ended. Ask the person to run the command in a terminal." });
    expect(r.board.get(r.id)).toEqual(before);
  }
});

test("#2309 Tasks reports a lost roster grant even when the PR reader caught it", async () => {
  const r = conductorRig(), before = r.board.get(r.id), pending = Promise.withResolvers<void>();
  r.state.gate = pending.promise;
  const reply = r.tasks.acceptPlanDeparture("claude", r.id, A, "required companion", () => {});
  expect(r.state.calls).toHaveLength(1);
  r.live.roster = false;
  pending.resolve();
  await expect(reply).rejects.toBeInstanceOf(DepartureGrantEnded);
  expect(r.board.get(r.id)).toEqual(before);
});
