import { fakeGhWith, pr } from "./helpers/sdlc-fake-gh.ts";
import { expect, test } from "bun:test";
import { readMergeQueue, type DeliveryTask } from "../src/hub/sdlc-queue.ts";
import { readSdlcPr, sdlcConfig, type SdlcGh } from "../src/hub/sdlc.ts";
const A = "a".repeat(40), B = "b".repeat(40), M = "c".repeat(40);
const config = sdlcConfig({ mode: "enforce", required_checks: ["gate"] });
const task = (id: number, pr: number, after: number[] = [], privateTask = false): DeliveryTask => ({ id, after, private: privateTask, receipt: { repo: "owner/repo", issue: id, pr, stage: "implement", reviewedHead: A, localHead: A, localResult: "passed" } });
function fake(options: { ids?: number[]; heads?: Record<number, string>; paths?: Record<number,string[]>; merged?: number[]; incomplete?: boolean; changeTypes?: Record<number, string> } = {}) {
  const calls: string[][] = [], ids = options.ids ?? [1,2];
  const run: SdlcGh = async args => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") return { code: 0, stdout: JSON.stringify(ids.map(number => ({ number, headRefOid: options.heads?.[number] ?? A, baseRefName: "main", baseRefOid: M }))) };
    if (args[0] === "pr") {
      const pr = Number(args[2]), paths = options.paths?.[pr] ?? ["src/shared.ts"], head = options.heads?.[pr] ?? A;
      return { code: 0, stdout: JSON.stringify({ headRefOid: head, isDraft: false, baseRefName: "main", baseRefOid: M, state: options.merged?.includes(pr) ? "MERGED" : "OPEN", changedFiles: paths.length + (options.incomplete ? 1 : 0), statusCheckRollup: [{ name: "gate", conclusion: "SUCCESS" }], reviewDecision: "APPROVED", reviewRequests: [], files: paths.map(path => ({path, changeType: options.changeTypes?.[pr] ?? "MODIFIED"})), mergeCommit: options.merged?.includes(pr) ? { oid: M } : undefined }) };
    }
    const finalQuery = args.find(arg => arg.startsWith("query=") && arg.includes("queue_p"));
    if (finalQuery) {
      const repository: Record<string, unknown> = Object.fromEntries([...finalQuery.matchAll(/queue_p([0-9]+):/g)].map(match => {
        const number = Number(match[1]), paths = options.paths?.[number] ?? ["src/shared.ts"];
        const gates = {
          headRefOid: options.heads?.[number] ?? A, state: "OPEN", isDraft: false,
          baseRefName: "main", baseRefOid: M, changedFiles: paths.length + (options.incomplete ? 1 : 0),
          reviewDecision: "APPROVED", reviewRequests: { nodes: [], pageInfo: { hasNextPage: false } },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
          statusCheckRollup: { contexts: { nodes: [{ name: "gate", conclusion: "SUCCESS" }], pageInfo: { hasNextPage: false } } },
        };
        return [`queue_p${number}`, gates];
      }));
      for (const match of finalQuery.matchAll(/queue_i([0-9]+):issue\(number:([0-9]+)\)/g)) {
        repository[`queue_i${match[1]}`] = { number: Number(match[2]), labels: { nodes: [], pageInfo: { hasNextPage: false } } };
      }
      repository.pullRequests = { nodes: ids.map(number => ({ number, headRefOid: options.heads?.[number] ?? A, baseRefName: "main", baseRefOid: M })), pageInfo: { hasNextPage: false } };
      return { code: 0, stdout: JSON.stringify({ data: { repository } }) };
    }
    const number = Number(args.at(-1)?.split("=")[1]), issueArg = args.find(arg => arg.startsWith("issue="));
    return { code: 0, stdout: JSON.stringify({ data: { repository: {
      pullRequest: { headRefOid: options.heads?.[number] ?? A, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } },
      ...(issueArg ? { issue: { number: Number(issueArg.split("=")[1]), labels: { nodes: [], pageInfo: { hasNextPage: false } } } } : {}),
    } } }) };
  };
  return { run, calls };
}
test("merge queue uses explicit dependency order and never guesses precedence from touching paths (#257)", async () => {
  const f = fake(), links = [task(1,1),task(2,2)];
  const unknown = await readMergeQueue("owner/repo",config,links,f.run);
  expect(unknown.conflicts).toEqual([{left:1,right:2,files:1,order:"person_required"}]); expect(unknown.rows.every(r => !r.ready)).toBe(true);
  const ordered = await readMergeQueue("owner/repo",config,[task(1,1),task(2,2,[1])],f.run);
  expect(ordered.order).toEqual([1,2]); expect(ordered.conflicts[0]?.order).toBe("dependency"); expect(ordered.rows[0]?.ready).toBe(true); expect(ordered.rows[1]?.ready).toBe(false); expect(ordered.rows[1]?.blockers).toContain("dependency PR is still open");
  expect(JSON.stringify(ordered)).not.toContain("src/shared.ts"); expect(f.calls.flat().join(" ")).not.toContain("body"); expect(f.calls.flat().join(" ")).not.toContain("merge --");
});
test("queue stale heads incomplete files private and unlinked work remain blocked (#257)", async () => {
  const old = await readMergeQueue("owner/repo",config,[task(1,1)],fake({ids:[1],heads:{1:B}}).run); expect(old.rows[0]?.ready).toBe(false); expect(old.rows[0]?.blockers).toContain("current head has not been reviewed");
  const incomplete = await readMergeQueue("owner/repo",config,[task(1,1)],fake({ids:[1],incomplete:true}).run); expect(incomplete.complete).toBe(false); expect(incomplete.rows[0]?.ready).toBe(false); expect(incomplete.rows[0]?.blockers).toContain("PR file coverage is incomplete or unknown");
  const f = fake({ids:[1]}); const privateView = await readMergeQueue("owner/repo",config,[task(1,1,[],true)],f.run); expect(privateView.rows[0]?.private).toBe(true); expect(f.calls).toHaveLength(1); expect(privateView.rows[0]?.head).toBeUndefined();
  const unlinked = await readMergeQueue("owner/repo",config,[],fake({ids:[1]}).run); expect(unlinked.rows[0]?.ready).toBe(false); expect(unlinked.rows[0]?.blockers).toContain("issue identity missing");
});
test("#1047 queue readiness rejects newer owner heads and withdrawn approval bindings even when the receipt and PR still match", async () => {
  const approved = { head: A, latestHead: A, mismatch: false, current: true };
  const cases: [Partial<DeliveryTask>, string][] = [
    [{ latestHead: B }, "latest reported head differs from approved head"],
    [{ latestHead: A, approval: { ...approved, current: false } }, "approval is not current at the latest reported head"],
    [{ latestHead: A, approval: { ...approved, mismatch: true } }, "approval is not current at the latest reported head"],
    [{ latestHead: A, approval: { ...approved, head: B } }, "approval is not current at the latest reported head"],
    [{ approval: { ...approved, latestHead: B } }, "approval is not current at the latest reported head"],
  ];
  for (const mode of ["off", "advise", "enforce"] as const) {
    const cfg = sdlcConfig({ mode, required_checks: ["gate"] });
    for (const [metadata, gate] of cases) {
      const report = await readMergeQueue("owner/repo", cfg, [{ ...task(1, 1), ...metadata }], fake({ ids: [1] }).run);
      expect(report.rows[0]?.head).toBe(A);
      expect(report.rows[0]?.ready).toBe(false);
      expect(report.rows[0]?.blockers).toContain(gate);
    }
    for (const metadata of [{}, { latestHead: A, approval: approved }]) {
      const report = await readMergeQueue("owner/repo", cfg, [{ ...task(1, 1), ...metadata }], fake({ ids: [1] }).run);
      expect(report.rows[0]?.ready).toBe(true);
    }
  }
});
test("dependency merge proof cycles and truncation retain their uncertainty (#257)", async () => {
  const merged = await readMergeQueue("owner/repo",config,[task(1,1),task(2,2,[1])],fake({ids:[2],merged:[1]}).run); expect(merged.rows[0]?.ready).toBe(true);
  const missing = await readMergeQueue("owner/repo",config,[task(2,2,[99])],fake({ids:[2]}).run); expect(missing.rows[0]?.ready).toBe(false);
  const cycle = await readMergeQueue("owner/repo",config,[task(1,1,[2]),task(2,2,[1])],fake().run); expect(cycle.complete).toBe(false); expect(cycle.order).toEqual([]);
  const truncated = await readMergeQueue("owner/repo",config,[],fake({ids:Array.from({length:17},(_,i)=>i+1)}).run); expect(truncated.truncated).toBe(true); expect(truncated.complete).toBe(false); expect(truncated.rows).toHaveLength(16);
  await expect(readMergeQueue("--bad/repo",config,[],fake().run)).rejects.toThrow("owner/repository");
});

test("gsd-lite queue readiness uses current board phase views and keeps absent or failed views unknown (#257)", async () => {
 const c=sdlcConfig({mode:"enforce",workflow:"gsd-lite",required_checks:["gate"]}),t=task(1,1);
 t.receipt!.phase={id:"delivery",head:A,tasks:[],criteria:[{id:"check",required:true,result:"verified",refs:["sha256:"+"f".repeat(64)]}]};
 t.phase={ready:true,blockers:[],id:"delivery"};
 expect((await readMergeQueue("owner/repo",c,[t],fake({ids:[1]}).run)).rows[0]?.ready).toBe(true);
 t.phase=undefined;expect((await readMergeQueue("owner/repo",c,[t],fake({ids:[1]}).run)).rows[0]?.blockers).toContain("criteria board evidence unknown");
 t.phase={ready:false,blockers:["criterion check: unverified"]};expect((await readMergeQueue("owner/repo",c,[t],fake({ids:[1]}).run)).rows[0]?.ready).toBe(false);
});
test("truncated open PR coverage blocks every otherwise ready queue row (#257)", async () => {
 const ids=Array.from({length:17},(_,i)=>i+1), paths=Object.fromEntries(ids.map(id=>[id,[`src/unique-${id}.ts`]]));
 const report=await readMergeQueue("owner/repo",config,ids.map(id=>task(id,id)),fake({ids,paths}).run);
 expect(report.truncated).toBe(true);expect(report.rows).toHaveLength(16);
 expect(report.rows.every(row=>!row.ready)).toBe(true);
 expect(report.rows.every(row=>row.blockers.includes("open PR coverage truncated; touching order unknown"))).toBe(true);
 const complete=await readMergeQueue("owner/repo",config,[task(1,1)],fake({ids:[1],paths}).run);expect(complete.rows[0]?.ready).toBe(true);
});
test("unknown or private peer PR file coverage blocks ordinary readiness without private reads (#257)", async () => {
 const paths={1:["src/one.ts"],2:["src/two.ts"]};
 for(const unknown of ["files","base"]){
  const f=fake({paths}),run:SdlcGh=async args=>{const result=await f.run(args);if(args[0]==="pr"&&args[1]==="view"&&args[2]==="2"){const row=JSON.parse(result.stdout);if(unknown==="files")row.changedFiles=2;else delete row.baseRefName;return{code:0,stdout:JSON.stringify(row)}}return result};
  const incomplete=await readMergeQueue("owner/repo",config,[task(1,1),task(2,2)],run);
  expect(incomplete.rows[0]?.ready).toBe(false);expect(incomplete.rows[0]?.blockers).toContain("open PR file coverage incomplete; touching order unknown");
 }
 const privateFake=fake({paths}),privateView=await readMergeQueue("owner/repo",config,[task(1,1),task(2,2,[],true)],privateFake.run);
 expect(privateView.rows[0]?.ready).toBe(false);expect(privateView.rows[1]?.private).toBe(true);
 expect(privateFake.calls.filter(args=>args[0]==="pr"&&args[1]==="view").map(args=>args[2])).toEqual(["1"]);
});
test("queue completeness includes verified target branches beyond complete file pagination (#257)", async () => {
 const f=fake({ids:[1]}),run:SdlcGh=async args=>{const result=await f.run(args);if(args[0]==="pr"&&args[1]==="view"){const row=JSON.parse(result.stdout);delete row.baseRefName;return{code:0,stdout:JSON.stringify(row)}}return result};
 const unknown=await readMergeQueue("owner/repo",config,[task(1,1)],run);
 expect(unknown.complete).toBe(false);expect(unknown.rows[0]?.ready).toBe(false);
 const known=await readMergeQueue("owner/repo",config,[task(1,1)],fake({ids:[1]}).run);expect(known.complete).toBe(true);
});
test("touching PRs and their dependents stay unordered until a person supplies dependency order (#257)", async () => {
 const paths={1:["src/shared.ts"],2:["src/shared.ts"],3:["src/child.ts"],4:["src/independent.ts"]};
 const report=await readMergeQueue("owner/repo",config,[task(1,1),task(2,2),task(3,3,[1]),task(4,4)],fake({ids:[1,2,3,4],paths}).run);
 expect(report.order).toEqual([4]);expect(report.unordered).toEqual([1,2,3]);expect(report.complete).toBe(false);expect(report.rows.find(row=>row.pr===4)?.ready).toBe(true);
 const ordered=await readMergeQueue("owner/repo",config,[task(1,1),task(2,2,[1])],fake({paths}).run);
 expect(ordered.order).toEqual([1,2]);expect(ordered.unordered).toBeUndefined();expect(ordered.complete).toBe(true);
 const truncated=await readMergeQueue("owner/repo",config,[],fake({ids:Array.from({length:17},(_,i)=>i+1)}).run);expect(truncated.order).toEqual([]);
});
test("open PR identity readback fence invalidates added removed or unavailable sets (#257)", async () => {
 for(const final of [{code:0,stdout:"[]"},{code:0,stdout:JSON.stringify([{number:1,headRefOid:A,baseRefName:"main",baseRefOid:M},{number:2,headRefOid:A,baseRefName:"main",baseRefOid:M}])},{code:1,stdout:"PRIVATE_LIST_ERROR_MARKER"},{code:0,stdout:JSON.stringify([{number:1,headRefOid:A,baseRefName:"main",baseRefOid:M},{number:1,headRefOid:A,baseRefName:"main",baseRefOid:M}])}]){
  const f=fake({ids:[1]}),run:SdlcGh=async args=>{
   const reply=await f.run(args);
   if(!args.some(arg=>arg.startsWith("query=")&&arg.includes("queue_p")))return reply;
   if(final.code!==0)return final;
   const data=JSON.parse(reply.stdout);data.data.repository.pullRequests.nodes=JSON.parse(final.stdout);
   return{code:0,stdout:JSON.stringify(data)};
  };
  const report=await readMergeQueue("owner/repo",config,[task(1,1)],run);
  expect(report.complete).toBe(false);expect(report.rows[0]?.ready).toBe(false);expect(report.order).toEqual([]);expect(report.unordered).toEqual([1]);expect(report.rows[0]?.blockers).toContain("open PR set changed or could not be reverified");expect(JSON.stringify(report)).not.toContain("PRIVATE_LIST_ERROR_MARKER");
 }
 const paths={1:["src/one.ts"],2:["src/two.ts"]},f=fake({paths});let lists=0;
 const run:SdlcGh=args=>args[0]==="pr"&&args[1]==="list"&&++lists>1?Promise.resolve({code:0,stdout:JSON.stringify([{number:2,headRefOid:A,baseRefName:"main",baseRefOid:M},{number:1,headRefOid:A,baseRefName:"main",baseRefOid:M}])}):f.run(args);
 expect((await readMergeQueue("owner/repo",config,[task(1,1),task(2,2)],run)).complete).toBe(true);
});
test("case-insensitive repository identities retain linked holders and merged dependencies (#257)", async () => {
 const predecessor=task(1,1),holder=task(2,2,[1]);predecessor.receipt!.repo="Owner/Repo";holder.receipt!.repo="OWNER/REPO";
 const report=await readMergeQueue("owner/repo",config,[predecessor,holder],fake({ids:[2],merged:[1]}).run);
 expect(report.rows[0]?.tasks).toEqual([2]);expect(report.rows[0]?.ready).toBe(true);expect(report.complete).toBe(true);
 predecessor.receipt!.repo="Owner/Other";
 expect((await readMergeQueue("owner/repo",config,[predecessor,holder],fake({ids:[2],merged:[1]}).run)).rows[0]?.ready).toBe(false);
});
test("final queue snapshot refuses changed heads even when open PR identities stay the same (#257)", async () => {
 const f=fake({paths:{1:["src/one.ts"],2:["src/two.ts"]}});
 const run:SdlcGh=async args=>{
  const reply=await f.run(args);if(!args.some(arg=>arg.startsWith("query=")&&arg.includes("queue_p")))return reply;
  const data=JSON.parse(reply.stdout);data.data.repository.pullRequests.nodes[0].headRefOid=B;data.data.repository.queue_p1.headRefOid=B;
  return{code:0,stdout:JSON.stringify(data)};
 };
 const report=await readMergeQueue("owner/repo",config,[task(1,1),task(2,2)],run);
 expect(report.complete).toBe(false);expect(report.order).toEqual([]);expect(report.rows.every(row=>!row.ready)).toBe(true);expect(report.unordered).toEqual([1,2]);
});
test("final queue snapshot rejects retargets and advancing bases without a head change (#257)", async () => {
 for(const target of [{baseRefName:"release",baseRefOid:M},{baseRefName:"main",baseRefOid:B}]){
  const f=fake({ids:[1]});
  const run:SdlcGh=async args=>{
   const reply=await f.run(args);if(!args.some(arg=>arg.startsWith("query=")&&arg.includes("queue_p")))return reply;
   const data=JSON.parse(reply.stdout);Object.assign(data.data.repository.pullRequests.nodes[0],target);Object.assign(data.data.repository.queue_p1,target);
   return{code:0,stdout:JSON.stringify(data)};
  };
  const report=await readMergeQueue("owner/repo",config,[task(1,1)],run);
  expect(report.complete).toBe(false);expect(report.order).toEqual([]);expect(report.rows[0]?.ready).toBe(false);
 }
});


test("private and mixed queue holders never expose board associations (#257)", async () => {
  for (const holders of [[task(937, 1, [], true)], [task(938, 1), task(937, 1, [], true)]]) {
    const f = fake({ ids: [1] });
    const report = await readMergeQueue("owner/repo", config, holders, f.run);
    expect(report.rows[0]).toMatchObject({ pr: 1, private: true, tasks: [], ready: false, after: [] });
    expect(JSON.stringify(report)).not.toContain("937"); expect(JSON.stringify(report)).not.toContain("938");
    expect(f.calls).toHaveLength(1);
  }
  const ordinary = await readMergeQueue("owner/repo", config, [task(938, 1)], fake({ ids: [1] }).run);
  expect(ordinary.rows[0]?.tasks).toEqual([938]);
});


test("final queue gate snapshot rejects changed checks reviews requests and threads on the same head (#257)", async () => {
  const f = fake({ paths: { 1: ["src/one.ts"], 2: ["src/two.ts"] } });
  const holders = [task(1, 1), task(2, 2)];
  expect((await readMergeQueue("owner/repo", config, holders, f.run)).rows.every(row => row.ready)).toBe(true);
  for (const kind of ["check", "review", "request", "thread", "pagination", "unavailable"] as const) {
    const run: SdlcGh = async args => {
      const reply = await f.run(args);
      if (!args.some(arg => arg.startsWith("query=") && arg.includes("queue_p"))) return reply;
      if (kind === "unavailable") return { code: 1, stdout: "" };
      const data = JSON.parse(reply.stdout), p = data.data.repository.queue_p1;
      if (kind === "check") p.statusCheckRollup.contexts.nodes[0].conclusion = "FAILURE";
      if (kind === "review") p.reviewDecision = "CHANGES_REQUESTED";
      if (kind === "request") p.reviewRequests.nodes.push({ requestedReviewer: { __typename: "User" } });
      if (kind === "thread") p.reviewThreads.nodes.push({ isResolved: false });
      if (kind === "pagination") p.statusCheckRollup.contexts.pageInfo.hasNextPage = true;
      return { code: 0, stdout: JSON.stringify(data) };
    };
    const report = await readMergeQueue("owner/repo", config, holders, run);
    expect(report.complete).toBe(false); expect(report.order).toEqual([]);
    expect(report.rows.every(row => !row.ready)).toBe(true); expect(report.unordered).toEqual([1, 2]);
  }
});


test("last remote queue read combines identities and gates without an intervening identity-only window (#257)", async () => {
  const f = fake({ ids: [1] }); let lists = 0, gateFailed = false;
  const run: SdlcGh = async args => {
    if (args[0] === "pr" && args[1] === "list" && ++lists > 1) gateFailed = true;
    const reply = await f.run(args);
    if (args.some(arg => arg.startsWith("query=") && arg.includes("queue_p"))) {
      const data = JSON.parse(reply.stdout);
      data.data.repository.queue_p1.statusCheckRollup.contexts.nodes[0].conclusion = gateFailed ? "FAILURE" : "SUCCESS";
      return { code: 0, stdout: JSON.stringify(data) };
    }
    return reply;
  };
  const report = await readMergeQueue("owner/repo", config, [task(1, 1)], run);
  expect(report.rows[0]?.ready).toBe(!gateFailed);
  expect(f.calls.at(-1)?.slice(0, 2)).toEqual(["api", "graphql"]);
  const query = f.calls.at(-1)?.find(arg => arg.startsWith("query=")) || "";
  expect(query).toContain("pullRequests(first:17,states:OPEN)");
  expect(query).toContain("queue_p1:pullRequest");
});

test("S3 merge queue carries Important and keeps nits on matching heads with counts only", async () => {
  const first = task(1, 1), second = task(2, 1);
  first.findings = [{ head: A, items: [{ id: "ONE_PRIVATE_ID", pass: "bugs", severity: "important", disposition: "open", path: "PRIVATE_PATH", rationale: "PRIVATE_REASON" }] }];
  second.findings = [{ head: A, items: [{ id: "TWO_PRIVATE_ID", pass: "compliance", severity: "nit", disposition: "open" }] }, { head: B, items: [{ id: "stale", pass: "security", severity: "important", disposition: "open" }] }];
  const view = await readMergeQueue("owner/repo", config, [first, second], fake({ ids: [1] }).run);
  expect(view.rows[0]?.findings).toEqual({ important: 2, nit: 1, openImportant: 2, openNit: 1, fixed: 0, falsePositive: 0, accepted: 0 });
  expect(view.rows[0]?.ready).toBe(false);
  expect(JSON.stringify(view)).not.toContain("PRIVATE");
  expect(JSON.stringify(view)).not.toContain("stale");
  const advise = await readMergeQueue("owner/repo", sdlcConfig({ mode: "advise", required_checks: ["gate"] }), [first, second], fake({ ids: [1] }).run);
  expect(advise.rows[0]?.ready).toBe(true);
  const changed = await readMergeQueue("owner/repo", config, [first, second], fake({ ids: [1], heads: { 1: M } }).run);
  expect(changed.rows[0]?.findings).toEqual({ important: 2, nit: 0, openImportant: 2, openNit: 0, fixed: 0, falsePositive: 0, accepted: 0 });
});

test("S3 private holder findings never reach a queue row or initiate its PR evidence read", async () => {
  const hidden = task(1, 1, [], true), visible = task(2, 1);
  hidden.findings = [{ head: A, items: [{ id: "PRIVATE_FINDING", pass: "bugs", severity: "important", disposition: "open", rationale: "PRIVATE_RATIONALE" }] }];
  visible.findings = [{ head: A, items: [{ id: "visible", pass: "bugs", severity: "nit", disposition: "open" }] }];
  const f = fake({ ids: [1] }), view = await readMergeQueue("owner/repo", config, [hidden, visible], f.run);
  expect(view.rows[0]?.private).toBe(true);
  expect(view.rows[0]?.findings).toBeUndefined();
  expect(view.rows[0]?.tasks).toEqual([]);
  expect(JSON.stringify(view)).not.toContain("PRIVATE");
  expect(f.calls).toHaveLength(1);
});

test("S2 merge queue uses shared complete metadata conformance without exposing file names", async () => {
  const holder = { ...task(1, 1), plan: { paths: ["other/"], revision: 1, fingerprint: "plan", accepted: [] } };
  const f = fake({ ids: [1] });
  const report = await readMergeQueue("owner/repo", config, [holder], f.run);
  expect(report.rows[0]?.ready).toBe(false);
  expect(report.rows[0]?.blockers).toContain("plan conformance: changed files outside the plan");
  expect(report.rows[0]?.planConformance).toEqual([{ task: 1, state: "departure", outside: 1, untouched: 1, accepted: false }]);
  expect(JSON.stringify(report)).not.toContain("src/shared.ts");
  const accepted = { ...holder, plan: { ...holder.plan, accepted: [{ repo: "owner/repo", pr: 1, head: A, revision: 1, fingerprint: "plan", paths: ["src/shared.ts"] }] } };
  expect((await readMergeQueue("owner/repo", config, [accepted], f.run)).rows[0]?.ready).toBe(true);
  const moved = { ...accepted, plan: { ...accepted.plan, revision: 2 } };
  expect((await readMergeQueue("owner/repo", config, [moved], f.run)).rows[0]?.ready).toBe(false);
});

test("S2 R1 private queue holders report conformance unknown without identities or reads", async () => {
 const f=fake({ids:[1]});
 const report=await readMergeQueue("owner/repo",config,[task(908172,1,[],true),task(908173,1)],f.run);
 expect(report.rows[0]?.planConformance).toEqual([{state:"unknown",outside:0,untouched:0,accepted:false}]);
 expect(report.rows[0]?.tasks).toEqual([]);expect(f.calls).toHaveLength(1);
 expect(JSON.stringify(report)).not.toContain("908172");expect(JSON.stringify(report)).not.toContain("908173");
});

for (const mode of ["off", "advise", "enforce"] as const) for (const changeType of ["RENAMED", "CHANGED"] as const) test(`S2 R2 ${changeType} keeps legacy queue order in ${mode}`, async () => {
 const holder={...task(1,1),plan:{paths:["src/"],revision:1,fingerprint:"plan",accepted:[]}};
 const f=fake({ids:[1],changeTypes:{1:changeType}});
 const view=await readMergeQueue("owner/repo",sdlcConfig({mode,required_checks:["gate"]}),[holder],f.run);
 expect(view.order).toEqual([1]);expect(view.unordered??[]).toEqual([]);expect(view.complete).toBe(true);
 expect(view.rows[0]?.blockers).not.toContain("open PR file coverage incomplete; touching order unknown");
 expect(view.rows[0]?.ready).toBe(mode!=="enforce"||changeType==="CHANGED");
 if(mode!=="off")expect(view.rows[0]?.planConformance?.[0]?.state).toBe(changeType==="RENAMED"?"unknown":"covered");
});

test("S2 R2 a rename never makes an independent covered PR unordered",async()=>{
 const holders=[1,2].map(id=>({...task(id,id),plan:{paths:["src/","docs/"],revision:1,fingerprint:"plan",accepted:[]}}));
 const f=fake({ids:[1,2],paths:{1:["src/renamed.ts"],2:["docs/readme.md"]},changeTypes:{1:"RENAMED"}});
 const view=await readMergeQueue("owner/repo",config,holders,f.run);
 expect(view.order).toEqual([1,2]);expect(view.unordered??[]).toEqual([]);expect(view.complete).toBe(true);
 expect(view.rows[0]?.ready).toBe(false);expect(view.rows[1]?.ready).toBe(true);
 expect(view.rows[0]?.blockers).toContain("plan conformance unknown");
});

test("#2537: the queue sees a pending aggregate on both reads and refuses a change on reread", async () => {
  const name = "check (ubuntu-latest)", workflowName = "check";
  const aggregate = { name, workflowName, status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-25T09:50:00Z" };
  const shard = { name: name + " shard 6/6", workflowName, status: "IN_PROGRESS", startedAt: "2026-12-25T09:56:00Z" };
  const settings = sdlcConfig({ mode: "enforce", required_checks: [name] });
  const read = async (olderFirst: boolean) => {
    const checks = [aggregate, olderFirst ? { ...shard, startedAt: "2026-12-25T09:45:00Z" } : shard];
    const world = pr({ checks, review: "APPROVED" });
    const github = fakeGhWith([], { 1: world }, { onCall(args) {
      if (args.some(arg => arg.includes("queue_p1:"))) {
        // Only the GraphQL reread has run ids. The names, times and individual statuses are unchanged.
        world.checks = checks.map(({ workflowName, ...row }, index) => ({
          ...row, checkSuite: { workflowRun: { databaseId: 100 + index, runAttempt: 1, workflow: { resourcePath: workflowName } } },
        }));
      }
    } });
    const holder = task(1, 1);
    const initial = await readSdlcPr(holder.receipt!, github.run);
    expect(initial?.checks.find(check => check.name === name)?.state).toBe(olderFirst ? "passed" : "pending");
    const report = await readMergeQueue("owner/repo", settings, [holder], github.run);
    return { report, query: github.calls.flat().find(arg => arg.includes("queue_p1:")) };
  };
  const { report, query } = await read(false);
  expect(report.complete).toBe(true);
  expect(report.rows[0]?.ready).toBe(false);
  expect(report.rows[0]?.blockers).toContain("required check " + name + ": not successful on current head");
  expect(query).toMatch(/workflowRun\s*\{[^}]*databaseId[^}]*runAttempt/);
  const changed = (await read(true)).report;
  expect(changed.complete).toBe(false);
  expect(changed.order).toEqual([]);
});
