import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publisherState } from "../scripts/agent-compat-watch.ts";
import { prepareCompatArtifacts, type CompatBuildContext } from "../scripts/compat-prepare.ts";
import { GithubApiError, runCompatPublisher } from "../scripts/compat-publish-run.ts";
import type { PublishManifestEntry } from "../scripts/compat-publish.ts";
import { CompatFakeGithub as FakeGithub, FAKE_BASE as BASE, FAKE_PLUGIN as PLUGIN, FAKE_REPO as REPO, FAKE_SERVER as SERVER, FAKE_SOURCE as SOURCE } from "./helpers/compat-fake-github.ts";

// #2473 E1: the REAL output of the preparer (watch.json in, index.json and bundles out) goes into the publisher against an in-memory GitHub. Nothing is hand-built.
import { readCompatVerified } from "../scripts/compat-publish-files.ts";
import {upstreamIdentities} from "../scripts/compat-publish.ts";
import {SOURCES} from "../scripts/compat-sources.ts";
const IDS=["kimi-acp","kimi-capabilities","kimi-review","kimi-tui"] as const, UP=upstreamIdentities(SOURCES), NOTICE = "plugins/agent-hub/ROLE-NOTICE.md", DATE = "2026-11-07";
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
  async function prepare(version: string, failing: string[] = [], extra: Record<string, unknown> = {}, useLiveState = true, pick: readonly string[]=IDS, missing: string[]=[], versions: Record<string,string>={}) {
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



type World = ReturnType<typeof world>;
const [a,b,c,d] = IDS;
const V = ["98.0.0", "99.0.0", "100.0.0", "101.0.0"] as const;
const branch = (members: string[], version: string) => "compat/" + [...members].sort().join("+") + "-" + version;
const targets = [branch([a], V[0]), branch([b], V[1]), branch([c], V[2]), branch([d], V[3])] as const;
const row = (w: World, ref: string) => w.api.pulls.find(x => x.head.ref === ref && x.state === "open");
const abc = async (w: World, ids: string[], version: string) =>
  runCompatPublisher((await w.prepare(version, [], {}, true, ids)).input, w.api);
const dispatch = (w: World, start: number) => w.api.writes.slice(start)
  .filter(x => x.route.endsWith("/dispatches")).map(x => (x.body as { ref: string }).ref);

for (const fault of ["no-dispatch","bundle-plan","PR-503","empty-response","partial-job"]) for (const orphan of [false,true]) {
  if (orphan && (fault==="empty-response"||fault==="partial-job")) continue;
  test("1836 independent release and tracker: "+fault+" orphan="+orphan,async()=>{
    const w=world();try{
      const pair=branch([a,b],V[0]);
      await abc(w,[a,b],V[0]);
      if(fault==="bundle-plan")await abc(w,[c],V[2]);
      else{
        w.api.dispatchFails=true;
        await expect(abc(w,[b],V[1])).rejects.toThrow();
        w.api.dispatchFails=false;
      }
      if(orphan)w.api.refs.set(targets[0],BASE);
      const pick=fault==="bundle-plan"?[a,b,c,d,"pi"]:[a,b,d,"pi"];
      const before=await w.prepare(V[0],[d],{},true,pick,[],fault==="bundle-plan"?{[b]:V[1],[c]:V[1]}:{});
      if(fault==="bundle-plan")row(w,targets[2])!.state="closed";
      const send=w.api.request.bind(w.api);
      if(fault==="PR-503"||fault==="empty-response"){
        const pr=row(w,targets[1])!;
        w.api.request=async(m,r,v)=>{
          if(m==="GET"&&r.endsWith("/pulls/"+pr.number)){
            if(fault==="PR-503")throw new GithubApiError(503);
            return null;
          }
          return send(m,r,v);
        };
      }
      if(fault==="partial-job")w.api.runs.push({head_sha:row(w,targets[1])!.head.sha,event:"workflow_dispatch",jobs:[{name:"decision"}]});
      const n=w.api.writes.length;
      let check: unknown = "ok", apply: unknown = "ok", result;
      try{await runCompatPublisher({...before.input,validateOnly:true},w.api)}catch(e){check=e}
      try{result=await runCompatPublisher(before.input,w.api)}catch(e){apply=e}
      const outcome={fault,orphan,check,apply,kept:!!row(w,pair),notes:w.api.comments.length,dispatched:dispatch(w,n),independent:!!row(w,branch(["pi"],V[0])),tracker:w.api.writes.slice(n).some(x=>x.route.includes("/issues")&&JSON.stringify(x.body).includes(d)),refused:result?.refused};
      expect(outcome).toMatchObject({check:"ok",apply:"ok",kept:true,notes:0,independent:true,tracker:true});
      expect(outcome.dispatched).toEqual([branch(["pi"],V[0])]);
    }finally{w.cleanup()}
  });
}

// Exercise the original probe's successful chain assertions alongside the partial failures.
test("#2473 four independent releases replace three overlapping groups with the exact receipts", async () => {
  const w = world();
  function confirm(ref: string, members: string[], version: string) {
    const prs = w.api.pulls.filter(p => p.state === "open" && p.head.ref === ref);
    expect(prs).toHaveLength(1);
    const files = w.api.files(prs[0]!.head.sha);
    expect(files["scripts/compat-receipts/manifest.json"]).toBe(w.manifestText);
    for (const id of IDS) {
      const original = readCompatVerified(w.source, id);
      expect(readCompatVerified(files[SOURCE]!, id)).toEqual(members.includes(id) ? [...original, version] : original);
    }
    expect(Object.keys(files).filter(k => k.startsWith("docs/verification/")).sort())
      .toEqual(members.map(id => "docs/verification/" + DATE + "-compat-" + id + "-" + version + ".md").sort());
  }
  try {
    const old = IDS.slice(0, 3).map((_, i) => branch(IDS.slice(i, i + 2), V[i]!));
    for (const [i, ref] of old.entries()) {
      const members = IDS.slice(i, i + 2);
      await abc(w, members, V[i]!);
      confirm(ref, members, V[i]!);
    }
    expect(w.open().sort()).toEqual([...old].sort());
    expect(w.api.comments).toHaveLength(0);
    const versions = Object.fromEntries(IDS.map((id, i) => [id, V[i]!]));
    const { input } = await w.prepare(V[0], [], {}, true, IDS, [], versions);
    const result = await runCompatPublisher(input, w.api);
    expect(w.open().sort()).toEqual([...targets].sort());
    expect(w.api.comments.map(n => n.number).sort()).toEqual(w.api.pulls.slice(0, 3).map(p => p.number).sort());
    for (const [i, target] of targets.entries()) confirm(target, [IDS[i]!], V[i]!);
    expect(result.pullRequests.map(p => p.id).sort()).toEqual([...IDS].sort());
  } finally { w.cleanup(); }
});
