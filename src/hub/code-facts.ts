import { LeanMeasurement, type LeanObserver, type ProcessResult } from "./lean-evidence.ts";
import { bunCommand } from "../cli/self-command.ts";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { childEnv, stopOwnedProcess, trackGroup } from "./child-process.ts";
import { hubGitEnv, hubGitSync } from "./git.ts";
import { foldSegment } from "./permission-mode.ts";
import { realPath } from "./project.ts";
import { releaseTrackedClean } from "./release-worktree.ts";
import { decodeLeanPrContext, leanPrContextCurrent, prepareLeanPrContext, screenLeanSymbols, prepareLeanLauncher, type LeanLauncher, type LeanPrContextValue } from "./lean-code-facts.ts";
import { decodeLeanLookup, leanLookup, leanMemoryVersion } from "./lean-memory-facts.ts";
import { decodeLeanDelta, type LeanDelta } from "./lean-quality-delta.ts";

export interface CodeSymbol { name: string; kind: string; path: string; line: number; endLine?: number; ambiguous: boolean; change: "unknown" }
type CodeFactReason = "unsupported version" | "shortened answer" | "tree too large";
export type CodeFactResult<T> = { state: "known"; value: T; provider?: "alean"; complete?: boolean; version?: string } | { state: "unknown"; provider?: "alean"; reason?: CodeFactReason };
interface CodeLocation { task?: number; repo: string; head: string; private?: boolean; priority?: "optional" }
interface MemoryOptions extends Omit<CodeLocation, "repo" | "head"> {
  lean?: boolean;
  file?: string;
  current?: () => boolean;
}
interface LeanOptions extends Omit<CodeLocation, "repo" | "head"> {
  current?: () => boolean;
  allowed?: (text: string) => boolean;
  binding?: string;
}
// used-by: test/code-facts-priority-684.test.ts
export const OPTIONAL_CODE_UNKNOWN_TTL_MS = 5000;
const unknown = (reason?:CodeFactReason): {state:"unknown";reason?:CodeFactReason} => reason?{state:"unknown",reason}:{state:"unknown"};
/** Coarse, fixed causes only: raw output, versions and paths never reach a person through these. */
const reasons=new Set<string>(["unsupported version","shortened answer","tree too large"]);
const SHA = /^[a-f0-9]{40}$/;
export const unindexedSymbolSyntax = (name: string, lean = false): boolean => name.includes("->") || !lean && /#|:/.test(name);
// Keep the owned group leader alive after the CLI exits, until the host has stopped every group member.
const LAUNCHER = String.raw`
const {writeSync,closeSync}=require("node:fs");
setInterval(()=>{},1000);
let code=null;
try { code=await Bun.spawn(process.argv.slice(1),{stdin:"ignore",stdout:"inherit",stderr:"ignore"}).exited; } catch {}
try { closeSync(1); } catch {}
writeSync(3,JSON.stringify({code})+"\n");
`;
const MAX_OUTPUT = 256 * 1024, MAX_SYMBOLS = 256, MAX_FILES = 4096, MAX_TREE_BYTES = 32 * 1024 * 1024, MAX_FILE_BYTES = 4 * 1024 * 1024;
const within = (root:string,file:string) => {const r=relative(root,file);return r !== ".." && !r.startsWith("../") && !isAbsolute(r);};
const text = (value:unknown,cap=512): value is string => typeof value === "string" && !!value && Buffer.byteLength(value)<=cap && !/[\p{Cc}\p{Cf}]/u.test(value);
const pathName = (value:unknown): value is string => text(value,2048) && !isAbsolute(value) && !value.includes("\\") && !value.split("/").some(p=>!p || [".","..",".git"].includes(foldSegment(p)));
const leanLimits = { maxOutput: MAX_OUTPUT, maxSymbols: MAX_SYMBOLS, text, pathName };
const integer = (value:unknown) => typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
interface Xml { tag:string; attrs:Record<string,string>; children:Xml[] }
/** Small bounded XML data reader: no DTD, entities, processing instructions or external resources. */
function xml(raw:string): Xml {
  let root:Xml|undefined;const stack:Xml[]=[];let count=0;
  const decode=(s:string)=>s.replace(/&(amp|lt|gt|quot|apos);/g,(_,e:string)=>({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"})[e]!);
  const tokens=raw.match(/<!--[\s\S]*?-->|<[^>]*>|[^<]+/g)??[];if(tokens.join("")!==raw)throw Error();
  for(const part of tokens) {
    if(part.startsWith("<!--"))continue;
    if(!part.startsWith("<")){if(part.trim())throw Error();continue;}
    if(part.startsWith("</")){if(!/^<\/[a-z][a-z0-9_-]*>$/.test(part)||stack.pop()?.tag!==part.slice(2,-1))throw Error();continue;}
    const m=/^<([a-z][a-z0-9_-]*)([\s\S]*?)(\/?)>$/.exec(part);if(!m || ++count>4096 || stack.length>16)throw Error();
    const attrs:Record<string,string>=Object.create(null);let rest=m[2]!;
    while(rest.trim()) {
      const a=/^\s+([a-z_][a-z0-9_-]*)="([^"<>]*)"/.exec(rest);if(!a || Object.hasOwn(attrs,a[1]!) || /&(?!amp;|lt;|gt;|quot;|apos;)/.test(a[2]!))throw Error();
      attrs[a[1]!]=decode(a[2]!);rest=rest.slice(a[0].length);
    }
    const node={tag:m[1]!,attrs,children:[] as Xml[]};
    if(stack.length)stack.at(-1)!.children.push(node);else {if(root)throw Error();root=node;}
    if(!m[3])stack.push(node);
  }
  if(!root || stack.length)throw Error();return root;
}
function cleanSymbol(name:unknown,kind:unknown,position:unknown,via?:unknown): CodeSymbol {
  if(via!==undefined && via!=="name" && via!=="resolved")throw Error();
  if(!text(name) || !text(kind,32) || !/^[a-z_]+$/.test(kind) || !text(position,2100))throw Error();
  const p=/^(.*):(\d+)$/.exec(position);if(!p || !pathName(p[1]) || !integer(p[2]) || Number(p[2])<1)throw Error();
  return {name,kind,path:p[1],line:Number(p[2]),ambiguous:via === "name",change:"unknown"};
}
function changed(raw:string,head:string,base:string,cwd:string): CodeSymbol[] {
  const root=xml(raw),a=root.attrs;
  // A budgeted or trimmed answer is a shortened one: name that cause, not a generic failure.
  if(root.tag==="pr-context" && (![undefined,"0","false","none"].includes(a.truncated) || ![undefined,"0"].includes(a.trim_level)))throw Error("shortened answer");
  if(root.tag!=="pr-context" || a.schema!=="ripwire.pr-context/v1" || !a.root || realPath(a.root)!==realPath(cwd) || !a.at || !head.startsWith(a.at) || a.at.length<9 || !a.base_sha || !base.startsWith(a.base_sha) || a.base_sha.length<9
    || a.anchor!=="merge-base" || a.direction!=="head-since-fork" || ![undefined,"0","false","none"].includes(a.truncated) || ![undefined,"0"].includes(a.trim_level) || ![undefined,"0","1","false","true"].includes(a.counts_floor))throw Error();
  const files=root.children.filter(n=>n.tag==="file");if(!integer(a.files)||Number(a.files)!==files.length)throw Error();
  const out:CodeSymbol[]=[];
  for(const file of files) {
    if(!pathName(file.attrs.p))throw Error();
    const group=file.children.find(n=>n.tag==="changed-symbols");if(!group || !integer(group.attrs.count))throw Error();
    const symbols=group.children.filter(n=>n.tag==="s");if(Number(group.attrs.count)!==symbols.length || !integer(file.attrs.symbols) || Number(file.attrs.symbols)<symbols.length)throw Error();
    for(const symbol of symbols) {
      if(![undefined,"0","false"].includes(symbol.attrs.capped))throw Error();
      const s=cleanSymbol(symbol.attrs.n,symbol.attrs.t,symbol.attrs.p,symbol.attrs.via);if(s.path!==file.attrs.p)throw Error();out.push(s);
    }
  }
  if(out.length>MAX_SYMBOLS)throw Error();return out;
}

/** Sole optional ripwire boundary. No model/config-selected command, no raw output in results or errors. */
export class CodeFacts {
  private readonly cache=new Map<string,Promise<CodeFactResult<unknown>>>();
  private readonly optionalUnknown=new Map<string,number>();
  private priorityWaiting=0;
  private active?:{id:string;optional:boolean;cancelled:boolean;done:Promise<void>};
  private busy=false;
  private closing=false;
  private pending?:Promise<CodeFactResult<unknown>>;
  private cancelActive?:()=>void;
  private failedChild?:ReturnType<typeof spawn>;
  private qualityWorker?: CodeFacts;
  private retained?:{tree?:{cwd:string;close:()=>void};child:ReturnType<typeof spawn>};
  async close():Promise<void> {
    this.closing=true;this.cancelActive?.();
    const stopped = await Promise.allSettled([this.active?.done ?? this.pending, this.qualityWorker?.close()]);
    if(this.retained){
      try{await stopOwnedProcess(this.retained.child,{group:true,termMs:50,killMs:500});this.retained.tree?.close();this.retained=undefined;}
      catch{throw Error("code facts cleanup unconfirmed");}
    }
    if (stopped.some(result => result.status === "rejected")) throw Error("code facts cleanup unconfirmed");
  }
  get leanMemory(): boolean { return this.options.leanMemory === true; }
  /** #1261: `trace` is a read-only timing tap for tests (the step's name, its wall time in ms and its outcome). Absent in production, where it costs one undefined check per step; it never changes an answer, a bound or a cap. */
  constructor(private readonly options:{leanMemory?:boolean;evidence?:LeanObserver;env?:NodeJS.ProcessEnv;timeoutMs?:number;now?:()=>number;trace?:(step:string,ms:number,outcome:string)=>void}={}) {}
  private git(repo:string,args:string[]) {
    const trace=this.options.trace,t0=trace?performance.now():0;
    const r=hubGitSync(["-C",repo,...args],{encoding:"utf8",env:hubGitEnv(childEnv(),{repositoryIsolation:true}),timeout:5000,maxBuffer:1024*1024});
    trace?.(`git ${args.slice(0,2).join(" ")}`,performance.now()-t0,r.error?.message??`status ${r.status}`);
    return r;
  }
  private value(repo:string,args:string[]):string {const r=this.git(repo,args);if(r.status!==0)throw Error();return r.stdout.trim();}
  private nativeEnv(cwd:string):NodeJS.ProcessEnv {
    const env=hubGitEnv(childEnv(this.options.env ?? process.env),{repositoryIsolation:true});
    const filters=this.git(cwd,["config","--name-only","--get-regexp","^filter\\..*\\.(clean|smudge|process|required)$"]);
    if(filters.status!==0 && filters.status!==1)throw Error();
    const keys=filters.stdout.trim()?filters.stdout.trim().split("\n"):[];
    if(keys.length>128 || keys.some(key=>!/^filter\.[A-Za-z0-9_.-]+\.(clean|smudge|process|required)$/.test(key)))throw Error();
    const config=["core.fsmonitor=false","core.hooksPath=/dev/null","diff.external=","core.pager=cat",...keys.map(key=>`${key}=${key.endsWith(".required")?"false":""}`)];
    env.GIT_CONFIG_GLOBAL="/dev/null";env.GIT_CONFIG_NOSYSTEM="1";env.GIT_ATTR_NOSYSTEM="1";env.GIT_PAGER="cat";delete env.GIT_EXTERNAL_DIFF;
    env.GIT_CONFIG_COUNT=String(config.length);
    config.forEach((item,index)=>{const at=item.indexOf("=");env[`GIT_CONFIG_KEY_${index}`]=item.slice(0,at);env[`GIT_CONFIG_VALUE_${index}`]=item.slice(at+1);});
    return env;
  }
  private async run(bin:string,args:string[],cwd:string,label="ripwire"):Promise<ProcessResult> {
    if(this.closing || this.active?.cancelled)return {code:1,out:"",bytes:0,cause:"stale"};
    const runtime = bunCommand();
    if (!runtime) return { code: 1, out: "", bytes: 0, cause: "launcher" };
    return new Promise(resolve=>{
      let child:ReturnType<typeof spawn>;const trace=this.options.trace,t0=trace?performance.now():0;
      try{child=spawn(runtime,["-e",LAUNCHER,"--",bin,...args],{cwd,env:this.nativeEnv(cwd),detached:true,stdio:["ignore","pipe","ignore","pipe"]});}catch{resolve({code:1,out:"",bytes:0,cause:"launcher"});return;}
      let size=0,done=false,failed=false,control="";const parts:Buffer[]=[];
      let ended=false;const outputEnd=new Promise<void>(resolveEnd=>child.stdout!.once("end",()=>{ended=true;resolveEnd();}));
      const finish=async(code:number|null,cause?:ProcessResult["cause"])=>{
        if(done)return;done=true;clearTimeout(timer);if(code===null)failed=true;
        if(code!==null && !ended)await Promise.race([outputEnd,Bun.sleep(500)]);
        if(!ended)code=null;
        try{await stopOwnedProcess(child,{group:true,termMs:50,killMs:500});}catch{this.failedChild=child;code=null;}
        if(this.cancelActive===cancel)this.cancelActive=undefined;
        trace?.(`${label} ${args.find(a=>a.startsWith("--"))?.split("=")[0]??"launch"}`,performance.now()-t0,failed?"failed, capped or cancelled":`code ${code}`);
        resolve({bytes:size,cause:cause ?? (code===null?"launcher":code!==0 && code!==3?"exit":undefined),code:failed?1:code??1,out:!failed && code!==null?Buffer.concat(parts).toString("utf8"):""});
      };
      const cancel=()=>{void finish(null,"stale");};this.cancelActive=cancel;
      const limit = label === "quality" ? 35_000 : 5000;
      const timer=setTimeout(()=>void finish(null,"timeout"),Math.max(1,Math.min(limit,this.options.timeoutMs ?? limit)));
      child.once("spawn",()=>trackGroup(child));
      child.stdout!.on("data",(b:Buffer)=>{if(failed)return;size+=b.length;if(size>MAX_OUTPUT){failed=true;void finish(null,"output_limit");return;}parts.push(b);});
      child.stdio[3]!.on("data",(b:Buffer)=>{
        if(done)return;control+=b.toString("utf8");if(control.length>64){void finish(null);return;}
        if(!control.endsWith("\n"))return;
        try{const message=JSON.parse(control);if(Object.keys(message).length!==1 || !(message.code===null || Number.isSafeInteger(message.code)&&message.code>=0&&message.code<=255))throw Error();void finish(message.code);}catch{void finish(null);}
      });
      child.once("error",()=>{void finish(null);});child.once("close",()=>{void finish(null);});
    });
  }
  private tree(repo:string,head:string):{cwd:string;close:()=>void} {
    const listing=this.git(repo,["ls-tree","-rlz","--full-tree",head]);
    // A listing past the git buffer is an oversized tree, not an unreadable one.
    if((listing.error as NodeJS.ErrnoException|undefined)?.code==="ENOBUFS")throw Error("tree too large");
    if(listing.status!==0)throw Error();
    const inventory=listing.stdout.trim();
    const entries=inventory ? inventory.split("\0").filter(Boolean).map(line=>{
      const m=/^(100644|100755) blob ([a-f0-9]{40}) +(\d+)\t([\s\S]+)$/.exec(line);if(!m || !pathName(m[4]))throw Error();return {mode:m[1]!,oid:m[2]!,size:Number(m[3]),name:m[4]!};
    }):[];
    // ponytail: regular-file trees only, <=4096 entries/32 MiB/4 MiB per file. Symlink/gitlink trees stay unknown; a verified materializer is the upgrade.
    // Sizes come with the listing, so an oversized tree is named before any object is read.
    if(entries.length>MAX_FILES || entries.some(e=>e.size>MAX_FILE_BYTES) || entries.reduce((sum,e)=>sum+e.size,0)>MAX_TREE_BYTES)throw Error("tree too large");
    // Always materialize: tracked-clean owner trees can still contain untracked or ignored analysis inputs.
    const parent=mkdtempSync(join(tmpdir(),"ahub-code-facts-")),cwd=join(parent,"tree");let registered=false;
    const close=()=>{
      let failed=false;
      if(registered){const r=this.git(repo,["worktree","remove","--force",cwd]);failed=r.status!==0;}
      rmSync(parent,{recursive:true,force:true});if(failed)throw Error();
    };
    try{
      if(this.git(repo,["worktree","add","--detach","--no-checkout",cwd,head]).status!==0)throw Error();registered=true;
      if(this.git(cwd,["read-tree",head]).status!==0)throw Error();
      // --batch needs explicit object ids; no working-tree filters or checkout hooks are invoked.
      const catAt=this.options.trace?performance.now():0;
      const result=hubGitSync(["-C",repo,"cat-file","--batch"],{input:entries.map(e=>e.oid).join("\n")+"\n",encoding:"latin1",env:hubGitEnv(childEnv(),{repositoryIsolation:true}),timeout:5000,maxBuffer:MAX_TREE_BYTES+1024*1024});
      this.options.trace?.("git cat-file --batch",performance.now()-catAt,result.error?.message??`status ${result.status}`);
      if(result.status!==0)throw Error();
      const bytes=Buffer.from(result.stdout,"latin1");let offset=0,total=0;
      for(const entry of entries){
        const end=bytes.indexOf(10,offset);if(end<0)throw Error();const m=/^([a-f0-9]{40}) blob (\d+)$/.exec(bytes.subarray(offset,end).toString("ascii"));
        if(!m || m[1]!==entry.oid || !integer(m[2]))throw Error();const size=Number(m[2]);total+=size;offset=end+1;
        if(size>MAX_FILE_BYTES || total>MAX_TREE_BYTES)throw Error("tree too large");if(offset+size>=bytes.length || bytes[offset+size]!==10)throw Error();
        const file=join(cwd,entry.name);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,bytes.subarray(offset,offset+size));chmodSync(file,entry.mode==="100755"?0o755:0o644);offset+=size+1;
      }
      if(offset!==bytes.length || !releaseTrackedClean(cwd,args=>{const r=this.git(cwd,args);return{code:r.status??1,stdout:r.stdout};}))throw Error();
      return{cwd,close};
    }catch{close();throw Error();}
  }
  private async query<T>(at:CodeLocation,key:string,read:(cwd:string,bin:string,version?:string)=>Promise<T>,workspace?:LeanLauncher & { measure: LeanMeasurement },retain=true):Promise<CodeFactResult<T>> {
    const measure = workspace?.measure;
    if (measure) measure.reason = "busy";
    if(this.closing || this.retained || at.private || !SHA.test(at.head))return unknown();
    const optional=at.priority==="optional";
    // A read-time graph poll must never take the next slot from review/completion work.
    if(optional && (this.priorityWaiting>0 || this.active && !this.active.optional))return unknown();
    let repo:string;try{repo=realPath(at.repo);}catch{return unknown();}
    const id=JSON.stringify([repo,at.head,key]),hit=this.cache.get(id);
    if(hit && !(this.active?.optional && !optional && this.active.id===id)){measure?.cacheHit();return structuredClone(await hit) as CodeFactResult<T>;}
    if(!optional && this.active?.optional) {
      const interrupted=this.active;
      this.priorityWaiting++;
      interrupted.cancelled=true;this.cache.delete(interrupted.id);this.cancelActive?.();
      try{await interrupted.done;}finally{this.priorityWaiting--;}
      return this.query(at,key,read,workspace,retain);
    }
    if(optional) {
      const now=(this.options.now ?? performance.now.bind(performance))(),until=this.optionalUnknown.get(id);
      if(until!==undefined && until>now){measure?.cacheHit();return unknown();}
      this.optionalUnknown.delete(id);
    }
    if(this.busy)return unknown(); // Preserve default-vs-default contention semantics.
    let finished!:()=>void;
    const active={id,optional,cancelled:false,done:new Promise<void>(resolve=>{finished=resolve;})};
    this.active=active;this.busy=true;this.failedChild=undefined;
    const job=(async()=>{
      let tree:ReturnType<CodeFacts["tree"]>|undefined;let answer:CodeFactResult<T>=unknown();let reason:CodeFactReason|undefined;
      try{
        if(workspace) {
          const { measure } = workspace;
          measure.reason = "stale";
          if(!leanPrContextCurrent(workspace))throw Error();
          const version=await this.run(workspace.bin,["--version"],workspace.root,"alean");
          if(active.cancelled || !leanPrContextCurrent(workspace))throw Error();
          measure.reason = version.cause ?? "version";
          if(version.code!==0)throw Error();
          const selected=leanMemoryVersion(version.out); // one rule for every alean call: 0.5.0 or later, exact output
          measure.version = selected;
          measure.reason = "format";
          const value=await read(workspace.root,workspace.bin,selected);
          measure.reason = "stale";
          if(active.cancelled || !leanPrContextCurrent(workspace))throw Error();
          answer={state:"known",value};
        } else {
          const found=Bun.which("ripwire",{PATH:(this.options.env??process.env).PATH});if(!found)throw Error();const bin=realPath(found);if(within(repo,bin))throw Error();
          tree=this.tree(repo,at.head);
          const version=await this.run(bin,["--version"],tree.cwd);if(active.cancelled || version.code!==0 || !/^ripwire 0\.6\.7(?:\s|$)/.test(version.out))throw Error(version.code===0 && /^ripwire \d+\.\d+\.\d+(?:\s|$)/.test(version.out)?"unsupported version":undefined);
          const value=await read(tree.cwd,bin);
          if(active.cancelled || this.value(tree.cwd,["rev-parse","HEAD"])!==at.head || !releaseTrackedClean(tree.cwd,args=>{const r=this.git(tree!.cwd,args);return{code:r.status??1,stdout:r.stdout};}))throw Error();
          answer={state:"known",value};
        }
      }catch(error){/* Optional derived evidence is unknown, never a review refusal. Only a fixed cause is kept. */
        if(error instanceof Error && reasons.has(error.message))reason=error.message as CodeFactReason;}
      finally{
        if(this.failedChild){this.retained={...(tree?{tree}:{}),child:this.failedChild};answer=unknown();}else try{tree?.close();}catch{answer=unknown();}
        this.busy=false;if(this.active===active)this.active=undefined;finished();
      }
      return answer.state==="unknown" && reason && !workspace ? unknown(reason) : answer;
    })();
    this.pending=job;if(retain)this.cache.set(id,job);
    if(this.cache.size>128)this.cache.delete(this.cache.keys().next().value!);
    void job.then(answer=>{
      if(answer.state==="unknown") {
        if(this.cache.get(id)===job)this.cache.delete(id);
        if(optional && !this.closing) {
          this.optionalUnknown.set(id,(this.options.now ?? performance.now.bind(performance))()+OPTIONAL_CODE_UNKNOWN_TTL_MS);
          if(this.optionalUnknown.size>128)this.optionalUnknown.delete(this.optionalUnknown.keys().next().value!);
        }
      } else this.optionalUnknown.delete(id);
    });
    return structuredClone(await job);
  }
  changedSymbols(repo:string,base:string,head:string,options:Omit<CodeLocation,"repo"|"head">={}):Promise<CodeFactResult<CodeSymbol[]>> {
    if(!SHA.test(base))return Promise.resolve(unknown());
    return this.query({...options,repo,head},`changed:${base}`,async(cwd,bin)=>{const r=await this.run(bin,[cwd,`--pr-context=${base}`,"--no-cache"],cwd);if(r.code!==0)throw Error();return changed(r.out,head,base,cwd);});
  }
  private leanInput(repo: string, root: string, base: string, head: string, paths: readonly string[]) {
    return prepareLeanPrContext(repo, root, base, head, paths, this.options.env ?? process.env, leanLimits);
  }
  leanIdentity(root: string, base: string, head: string, paths: readonly string[]): string | undefined {
    try { return this.leanInput(root, root, base, head, paths).identity; } catch { return; }
  }
  /** One background worker shares the bounded launcher and shutdown, leaving the facts slot available to review and memory. */
  async qualityDelta(root: string, base: string, head: string, paths: readonly string[], options: LeanOptions): Promise<LeanDelta | undefined> {
    if (this.closing || options.private) return;
    const measure = new LeanMeasurement(this.options.evidence, options.task);
    try {
      const prepared = this.leanInput(root, root, base, head, paths);
      prepared.current = options.current;
      const worker = this.qualityWorker ??= new CodeFacts(this.options);
      const result = await worker.query({ repo: root, head }, prepared.identity, async (cwd, bin) => {
        const args = ["delta", `${base}..${head}`, "--json"];
        const invoke = async (compute: boolean) => {
          const reply = await worker.run(bin, compute ? [...args, "--quality"] : args, cwd, compute ? "quality" : "alean");
          measure.reply(reply);
          if (!leanPrContextCurrent(prepared)) { measure.reason = "stale"; throw Error(); }
          return decodeLeanDelta(reply.out, reply.code, compute, cwd, base, head, leanLimits, options.allowed ?? (() => true));
        };
        const computed = await invoke(true);
        if (computed.quality.state === "unknown") return computed;
        // Read the producer's cache off the synchronous path. A missing report never triggers another computation.
        if (!leanPrContextCurrent(prepared)) { measure.reason = "stale"; throw Error(); }
        const cached = await invoke(false);
        if (cached.files !== computed.files || cached.added !== computed.added || cached.removed !== computed.removed || cached.unread !== computed.unread) throw Error();
        if (cached.quality.state === "known" && (cached.quality.engine !== computed.quality.engine || cached.quality.regressions !== computed.quality.regressions
          || cached.quality.minor !== computed.quality.minor || cached.quality.gating !== computed.quality.gating)) throw Error();
        return cached;
      }, { ...prepared, measure }, false);
      if (!this.closing && result.state === "known" && leanPrContextCurrent(prepared)) {
        const q = result.value.quality;
        if (q.state === "known") measure.finish({ query: "quality", state: "known", regressions: q.regressions, gating: q.gating });
        else { measure.reason = "producer"; measure.finish({ query: "quality", state: "unknown" }); }
        return result.value;
      }
    } catch { /* Optional evidence, never a refusal or raw producer diagnostic. */ }
    measure.finish({ query: "quality", state: "unknown" });
  }
  async changedSymbolsLean(repo: string, root: string, base: string, head: string, reviewable: readonly string[], options: LeanOptions = {}): Promise<CodeFactResult<CodeSymbol[]>> {
    const unavailable = { state: "unknown", provider: "alean" } as const;
    if (options.private) return unavailable;
    const measure = new LeanMeasurement(this.options.evidence, options.task);
    try {
      if (options.current && !options.current()) { measure.reason = "stale"; throw Error(); }
      const prepared = this.leanInput(repo, root, base, head, reviewable);
      prepared.current = options.current;
      const key = JSON.stringify(["alean", prepared.identity, options.binding]);
      const result = await this.query<LeanPrContextValue>({ ...options, repo, head }, key, async (cwd, bin, version) => {
        if (!version) throw Error();
        const r = await this.run(bin, prepared.args, cwd, "alean");
        measure.reply(r);
        if (!leanPrContextCurrent(prepared)) { measure.reason = "stale"; throw Error(); }
        if (r.code !== 0) throw Error();
        return screenLeanSymbols(decodeLeanPrContext(r.out, prepared, base, head, leanLimits, version), options.allowed);
      }, { ...prepared, measure });
      if (result.state !== "known" || !leanPrContextCurrent(prepared)) throw Error();
      const screened = screenLeanSymbols(result.value, options.allowed);
      measure.finish({ query: "symbols", state: "known", n: screened.items.length, complete: screened.complete });
      return { state: "known", value: screened.items, complete: screened.complete, provider: "alean", version: screened.version };
    } catch { measure.finish({ query: "symbols", state: "unknown" }); return unavailable; }
  }
  enclosing(repo:string,head:string,file:string,line:number,options:Omit<CodeLocation,"repo"|"head">={}):Promise<CodeFactResult<CodeSymbol[]>> {
    if(!pathName(file)||!Number.isSafeInteger(line)||line<1)return Promise.resolve(unknown());
    return this.query({...options,repo,head},`at:${file}:${line}`,async(cwd,bin)=>{
      const r=await this.run(bin,[cwd,`--at=${file}:${line}`,"--no-cache"],cwd);if(r.code!==0)throw Error();const node=xml(r.out),a=node.attrs;
      if(node.tag!=="at" || a.schema!=="ripwire.at/v1" || a.p!==file || Number(a.l)!==line || !integer(a.chain)||Number(a.chain)!==node.children.length || node.children.length>32)throw Error();
      return node.children.map(n=>{if(n.tag!=="s" || !integer(n.attrs.l)||!integer(n.attrs.el)||Number(n.attrs.el)<line || Number(n.attrs.l)>line)throw Error();return {...cleanSymbol(n.attrs.n,n.attrs.t,`${file}:${n.attrs.l}`,n.attrs.via),endLine:Number(n.attrs.el)};});
    });
  }
  private async relations(cwd:string,bin:string,symbol:string,kind:"callers"|"callees"):Promise<{defs:number;items:CodeSymbol[];countsFloor:boolean}> {
    const r=await this.run(bin,[cwd,`--${kind}=${symbol}`,"--json","--no-cache"],cwd);if(r.code!==0)throw Error();const v=JSON.parse(r.out);
    if(v.of!==symbol || !Number.isSafeInteger(v.defs)||v.defs<1 || !Number.isSafeInteger(v.count)||v.count<0 || !Array.isArray(v[kind])||v.count!==v[kind].length || v.count>MAX_SYMBOLS || realPath(v.root)!==realPath(cwd) || ![0,1,false,true].includes(v.counts_floor)
      || !Number.isSafeInteger(v.hop_tested)||v.hop_tested<0||!Number.isSafeInteger(v.hop_untested)||v.hop_untested<0
      || !Number.isSafeInteger(v.graph_ambiguous)||v.graph_ambiguous<0||!Number.isSafeInteger(v.graph_unresolved)||v.graph_unresolved<0)throw Error();
    if(v.defs!==1 || v.via!==undefined && v.via!=="resolved")throw Error(); // A name-only or multiply-defined seed is unknown, never a known empty neighbourhood.
    return {defs:v.defs,countsFloor:!!v.counts_floor,items:v[kind].map((s:Record<string,unknown>)=>({...cleanSymbol(s.n,s.t,s.p,s.via),ambiguous:s.via==="name" || v.defs>1 || v.graph_ambiguous>0}))};
  }
  private async memoryLookup<T>(repo: string, head: string, name: string, options: MemoryOptions, edges: boolean,
    read: (get: (verb: "callers" | "callees") => Promise<ReturnType<typeof decodeLeanLookup>>) => Promise<T>): Promise<CodeFactResult<T>> {
    if (options.private || !SHA.test(head)) return unknown();
    let lookup: ReturnType<typeof leanLookup>;
    try { lookup = leanLookup(name, options.file, edges, leanLimits); }
    catch { return unknown(); }
    const measure = new LeanMeasurement(this.options.evidence, options.task);
    try {
      const launcher = prepareLeanLauncher(realPath(repo), this.options.env ?? process.env);
      const workspace = { ...launcher, current: options.current, measure };
      const key = JSON.stringify(["alean", "memory", launcher.stamp, edges, name, options.file]);
      const result = await this.query({ ...options, repo, head }, key, (cwd, bin, version) => read(async verb => {
        if (!version || !leanPrContextCurrent(workspace)) throw Error();
        const args = ["facts", verb, ...(lookup.scope ? ["--in", lookup.scope] : []), name, "--rev", head, "--root", cwd];
        const answer = await this.run(bin, args, cwd, "alean");
        measure.reply(answer);
        if (!leanPrContextCurrent(workspace)) { measure.reason = "stale"; throw Error(); }
        const decoded = decodeLeanLookup(answer, lookup, verb, cwd, head, version, leanLimits);
        // A neighbour lookup needs a unique definition. Existence can report several.
        if (edges && decoded && decoded.definitions.length > 1) measure.reason = "ambiguous";
        return decoded;
      }), workspace);
      if (!leanPrContextCurrent(workspace)) { measure.reason = "stale"; throw Error(); }
      measure.finish({ query: "memory", state: result.state });
      return result;
    } catch { measure.finish({ query: "memory", state: "unknown" }); return unknown(); }
  }

  exists(repo:string,head:string,symbol:string,options:MemoryOptions={}):Promise<CodeFactResult<{exists:boolean;ambiguous:boolean;matchesPath?:boolean}>> {
    if(!text(symbol))return Promise.resolve(unknown());
    if (options.lean ?? this.leanMemory) return this.memoryLookup(repo, head, symbol, options, false, async get => {
      const answer = await get("callers");
      if (!answer) return { exists: false, ambiguous: false };
      const matching = answer.definitions.filter(row => row.path === options.file);
      return { exists: true, ambiguous: (matching.length || answer.definitions.length) > 1, matchesPath: matching.length > 0 };
    });
    return this.query({...options,repo,head},`exists:${symbol}`,async(cwd,bin)=>{const r=await this.run(bin,[cwd,`--callers=${symbol}`,"--no-cache"],cwd);
      if(r.code!==0){const n=xml(r.out);if(n.tag==="callers" && n.attrs.schema==="ripwire.callers/v1" && n.attrs.of===symbol && n.attrs.found==="0") {
        // ponytail: ripwire 0.6.7 can miss a qualified name whose bare method exists. Require a CLI/schema qualified-lookup attestation before trusting its absence.
        if(symbol.includes(".") || unindexedSymbolSyntax(symbol))throw Error();
        return{exists:false,ambiguous:false};
      }throw Error();}
      const n=xml(r.out);if(n.tag!=="callers" || n.attrs.schema!=="ripwire.callers/v1" || n.attrs.of!==symbol || !integer(n.attrs.defs)||Number(n.attrs.defs)<1)throw Error();return{exists:true,ambiguous:n.attrs.via==="name" || Number(n.attrs.defs)>1};});
  }
  neighbours(repo:string,head:string,symbol:string,depth=1,options:MemoryOptions={}):Promise<CodeFactResult<{callers:CodeSymbol[];callees:CodeSymbol[];hiddenAmbiguous:number;countsFloor:boolean}>> {
    if(depth!==1 || !text(symbol))return Promise.resolve(unknown());
    if (options.lean ?? this.leanMemory) {
      const split = symbol.indexOf(":");
      if (split < 1) return Promise.resolve(unknown());
      return this.memoryLookup(repo, head, symbol.slice(split + 1), { ...options, file: symbol.slice(0, split) }, true, async get => {
        const incoming = await get("callers");
        if (incoming?.definitions.length !== 1) throw Error();
        const outgoing = await get("callees");
        if (!outgoing || JSON.stringify(outgoing.definitions) !== JSON.stringify(incoming.definitions)) throw Error();
        const hiddenAmbiguous = incoming.hidden + outgoing.hidden;
        if (!Number.isSafeInteger(hiddenAmbiguous)) throw Error();
        return { callers: incoming.items, callees: outgoing.items, hiddenAmbiguous, countsFloor: true };
      });
    }
    return this.query({...options,repo,head},`neighbours:${symbol}:1`,async(cwd,bin)=>{
      const incoming=await this.relations(cwd,bin,symbol,"callers"),outgoing=await this.relations(cwd,bin,symbol,"callees"),callers=incoming.items,callees=outgoing.items;
      return {countsFloor:incoming.countsFloor || outgoing.countsFloor,callers:callers.filter(s=>!s.ambiguous),callees:callees.filter(s=>!s.ambiguous),hiddenAmbiguous:[...callers,...callees].filter(s=>s.ambiguous).length};
    });
  }
}
