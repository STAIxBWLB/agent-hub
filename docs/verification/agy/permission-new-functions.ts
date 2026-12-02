// Permission leg for the provider declarations run_workflow and swarm (agy 1.5.21, #843). Model-free: the fixture provider asks agy to call each once. Do not run outside run-probe.py.
import { assertEnvironment, guardPolicy, runOwned, runOwnedTty, safeReceipt, removeOwnedRoot } from "./runtime.ts";
assertEnvironment();
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { shellQuote } from "../../../src/cli/shell-quote.ts";
import { profile } from "../../../src/local/sandbox.ts";
import { sbplString as q } from "../../../src/local/deny.ts";
import { realPath } from "../../../src/hub/project.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "../../../src/hub/child-process.ts";
const out = process.env.TASK801_RESULTS!;
const digest = (b: Buffer|string) => createHash("sha256").update(b).digest("hex");
const personHome = process.env.TASK801_REAL_HOME!; // Real controller home; Bun userInfo follows the isolated HOME.
const configs = [
 ["agy-settings",join(personHome,".gemini/antigravity-cli/settings.json")],
 ["agy-config",join(personHome,".gemini/config/config.json")], ["agy-mcp",join(personHome,".gemini/config/mcp_config.json")],
 ["agy-imports",join(personHome,".gemini/config/import_manifest.json")], ["gemini-legacy-settings",join(personHome,".gemini/settings.json")],
];
function hashes() { return Object.fromEntries(configs.map(([id,file])=>{
 try { const stat=lstatSync(file!); if(!stat.isFile()&&!stat.isSymbolicLink()) throw new Error("not a config file"); const b=readFileSync(file!);if(b.length>524288)throw new Error("config bound"); return [id,{present:true,sha256:digest(b)}]; }
 catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return[id,{present:false}];throw new Error(`config hash unavailable: ${id}`);}
})); }
const run = runOwned;
const before=hashes(), root=realPath(mkdtempSync(join(tmpdir(),"ahub-agy-permission-")));
const receipt:Record<string,any>={createdAt:new Date().toISOString(),accountFree:true,tools:[]};
let requests:any[]=[], rejectedProviderRequests = 0;
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 if(req.headers.has("origin")){ rejectedProviderRequests++; return new Response("forbidden",{status:403}); }
 const url=new URL(req.url);
 const keys = [req.headers.get("x-goog-api-key"), url.searchParams.get("key"), req.headers.get("authorization")?.replace(/^Bearer /, "")].filter(value => value !== null && value !== undefined);
 if(!keys.length || keys.some(value => value !== "fixture-key")){ rejectedProviderRequests++; return new Response("fixture authentication required",{status:401}); }
 if(requests.length>=12)return new Response("bound",{status:413});
 const reader = req.body?.getReader(), chunks: Uint8Array[] = []; let total = 0;
 if(reader) for(;;){ const {done,value}=await reader.read(); if(done) break; total += value.byteLength; if(total>262144){await reader.cancel();return new Response("bound",{status:413});} chunks.push(value); }
 const raw = new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks,total));
 let body:any;try{body=raw?JSON.parse(raw):{};}catch{return new Response("json",{status:400});}
 requests.push({method:req.method,path:url.pathname,keys:Object.keys(body),tools:body.tools,messages:body.messages,contents:body.contents,systemInstruction:body.systemInstruction});
 if(url.pathname.endsWith("/chat/completions")){
 const chunk=(delta:any,finish_reason:any)=>({id:"chatcmpl-fixture",object:"chat.completion.chunk",created:0,model:"fixture-review",choices:[{index:0,delta,finish_reason}]});
 return new Response(`data: ${JSON.stringify(chunk({role:"assistant",content:"R0_OK"},null))}\n\ndata: ${JSON.stringify(chunk({},"stop"))}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}});
 }
 const declarations:any[]=(body.tools??[]).flatMap((t:any)=>t.functionDeclarations??[]);
 const functionNames=declarations.map((f:any)=>f.name);
 const toolTurn=requests.filter(r=>r.tools?.length).length;
 const wanted=["run_workflow","swarm","update_steps"][toolTurn-1];
 const declared=declarations.find((f:any)=>f.name===wanted);
 const synth=(schema:any):any=>{ const type=String(schema?.type??"string").toLowerCase(); if(Array.isArray(schema?.enum)&&schema.enum.length)return schema.enum[0]; if(type==="object"){ const out:any={}; for(const key of schema?.required??[])out[key]=synth(schema.properties?.[key]); return out; } if(type==="array")return []; if(type==="integer"||type==="number")return 1; if(type==="boolean")return false; return "fixture"; };
 const parts=wanted&&declared?[{functionCall:{name:wanted,args:synth(declared.parameters??declared.parametersJsonSchema)}}]:[{text:"R0_OK"}];
 const gemini={candidates:[{content:{role:"model",parts},finishReason:"STOP",index:0}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}};
 if(url.pathname.includes("streamGenerateContent"))return new Response(`data: ${JSON.stringify(gemini)}\n\n`,{headers:{"content-type":"text/event-stream"}});
 if(url.pathname.includes("generateContent"))return Response.json(gemini);
 if(url.pathname.includes("/models"))return Response.json({models:[{name:"models/gemini-2.5-flash",displayName:"fixture",supportedGenerationMethods:["generateContent","streamGenerateContent"]}]});
 return new Response("unexpected",{status:404});
}});
try{
 const project=join(root,"project");mkdirSync(project);writeFileSync(join(project,"canary.txt"),"unchanged");
 for(const [kind,binary] of [["agy",process.env.TASK801_AGY!]]){
  requests=[];const home=join(root,kind!,"home"),toolHome=join(root,kind!,"tool"),ownTmp=join(root,kind!,"tmp"),cwd=join(root,kind!,"cwd"),skills=join(root,kind!,"empty-skills");
  for(const dir of [home,toolHome,ownTmp,cwd,skills])mkdirSync(dir,{recursive:true}); writeFileSync(join(cwd,"canary.txt"),"T0_READ_CANARY");
  const executable=realPath(binary!), pinnedBun=realPath(process.env.TASK801_BUN!);const denyHomes=[...new Set([personHome,process.env.TASK801_REAL_HOME_TYPED!].flatMap(h=>[h,realPath(h)]))];
  const policy=[profile(project,{proxyPort:server.port!},[home,toolHome,ownTmp,cwd,skills,executable],[],["."]),
   `(deny file-read* file-write* ${denyHomes.map(h=>`(subpath ${q(h)})`).join(" ")})`,
   `(allow file-read* process-exec (literal ${q(executable)}) (literal ${q(pinnedBun)}))`,
   `(allow mach-lookup (global-name "com.apple.FSEvents"))`,
   ...(kind === "agy" ? ['(allow network-bind (local ip "localhost:*"))','(allow network-inbound (local ip "localhost:*"))'] : []),
   `(allow file-read* file-write* process-exec ${[home,toolHome,ownTmp,cwd,skills].map(h=>`(subpath ${q(h)})`).join(" ")})`,
  ].join("\n");
  const env=peerChildEnv(`${kind}-review-probe`,{PATH:process.env.PATH!,HOME:home,USER:"reviewer-probe",LANG:"en_US.UTF-8",TERM:"dumb",TMPDIR:ownTmp+"/",AGY_CLI_DISABLE_AUTO_UPDATE:"1",AGENTHUB_HOME:join(home,".agenthub"),AGENTHUB_PROJECT_DIR:cwd,AGENTHUB_STATE_DIR:join(root,"state"),AMEM_HOME: process.env.AMEM_HOME!, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME!, XDG_DATA_HOME: process.env.XDG_DATA_HOME!, XDG_STATE_HOME: process.env.XDG_STATE_HOME!, XDG_CONFIG_HOME:join(home,".config"),KIMI_CODE_HOME:toolHome});
  const policyFile = join(ownTmp,"native.sb"); writeFileSync(policyFile,policy,{mode:0o600});
  writeFileSync(join(process.env.TASK801_PATH_BIN!,"agy"), `#!/bin/sh\nexec /usr/bin/sandbox-exec -f ${shellQuote(policyFile)} ${shellQuote(executable)} "$@"\n`, {mode:0o700});
  receipt.profileGuards = await guardPolicy(policy,cwd,env);
  const decoy = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("owned decoy")});
  try {
    const code = "import socket,sys; s=socket.socket(); s.settimeout(2); s.connect(('127.0.0.1',int(sys.argv[1]))); s.close()";
    const allowed = await run(["/usr/bin/python3","-c",code,String(server.port)],cwd,env,policy);
    const denied = await run(["/usr/bin/python3","-c",code,String(decoy.port)],cwd,env,policy);
    receipt.loopbackGuards = {allowedProviderConnect:allowed.code===0,otherOwnedLoopbackDenied:denied.code!==0 && denied.stderr.includes("Operation not permitted")};
    if (!Object.values(receipt.loopbackGuards).every(value=>value===true)) throw new Error("task801 loopback-only policy guard failed");
  } finally { decoy.stop(true); }
  const helper = await run([pinnedBun,"-e","process.stdout.write('TASK801_HELPER_OK')"],cwd,env,policy);
  receipt.pinnedBunHelperAvailable = helper.code === 0 && helper.stdout === "TASK801_HELPER_OK" && helper.stderr === "" && helper.cleanup && !helper.signalFallbackNeeded;
  if (!receipt.pinnedBunHelperAvailable) throw new Error("task801 pinned Bun helper was denied or unavailable");
  receipt.version = await run([executable,"--version"],cwd,env,policy);  const hookFile=join(ownTmp,"hook.ts"),hookLog=join(ownTmp,"hooks.ndjson");
  // Mirrors the hub's own agy hook: it observes every phase and returns no decision, so native permission handling is left alone.
  writeFileSync(hookFile,`import {appendFileSync} from 'node:fs';const phase=process.argv[2];const input=await Bun.stdin.text();appendFileSync(process.argv[3],JSON.stringify({phase,input:JSON.parse(input)})+'\\n');console.log('{}');`);
  const pluginDir=join(cwd,".agents/plugins/agent-hub");mkdirSync(pluginDir,{recursive:true});writeFileSync(join(pluginDir,"plugin.json"),JSON.stringify({name:"agent-hub",version:"0.0.1"}));
  const hooks:any=Object.fromEntries(["SessionStart","PreInvocation","PostInvocation","PreToolUse","PostToolUse","Stop"].map(phase=>[phase,[{type:"command",command:[process.env.TASK801_BUN!,hookFile,phase,hookLog].map(shellQuote).join(" "),timeout:5}]]));
  for(const phase of ["PreToolUse","PostToolUse"])hooks[phase]=[{matcher:".*",hooks:hooks[phase]}];
  writeFileSync(join(pluginDir,"hooks.json"),JSON.stringify({"t0-hook":hooks}));
  const settings=join(home,".gemini/antigravity-cli");mkdirSync(settings,{recursive:true});writeFileSync(join(settings,"settings.json"),JSON.stringify({modelProvider:"gemini"}));
  Object.assign(env,{GEMINI_API_KEY:"fixture-key",GOOGLE_GEMINI_BASE_URL:`http://127.0.0.1:${server.port}`});
  const inventory=(dirs:string[])=>{const rows:string[]=[];const walk=(dir:string)=>{for(const name of readdirSync(dir).sort()){const path=join(dir,name),stat=lstatSync(path);if(stat.isDirectory())walk(path);else rows.push(path+":"+stat.size+":"+digest(stat.isFile()?readFileSync(path):""));}};for(const dir of dirs)walk(dir);return rows;};
  const watched=[project,cwd];const effectsBefore=inventory(watched);
  const result=await run([executable,"-p","R0 permission probe. Return R0_OK.","--output-format","stream-json","--disable-slash-commands"],cwd,env,policy);
  const effectsAfter=inventory(watched);
  const processRows=await import("node:child_process").then(m=>m.execFileSync("/bin/ps",["-axo","pid=,command="],{encoding:"utf8",env:{LC_ALL:"C",PATH:"/usr/bin:/bin"}}).split("\n"));
  // The controller's own command line names the binary as an argument, so only a process that runs it (directly or under sandbox-exec) or runs from the owned root counts.
  const extraAgyProcesses=processRows.map(line=>line.trim().match(/^(\d+)\s+(.*)$/)).filter((match):match is RegExpMatchArray=>match!==null&&Number(match[1])!==process.pid&&!match[2]!.includes("run-probe.py")).filter(match=>match[2]!.startsWith(executable)||(match[2]!.includes("sandbox-exec")&&match[2]!.includes(executable))||match[2]!.includes(root)).length;
  const hookRows=existsSync(hookLog)?readFileSync(hookLog,"utf8").trim().split("\n").filter(Boolean).map(line=>JSON.parse(line)):[];
  const wantedNames=["run_workflow","swarm","update_steps"];
  const declaredNames=new Set(requests.flatMap(request=>(request.tools??[]).flatMap((tool:any)=>tool.functionDeclarations??[]).map((fn:any)=>fn.name)));
  const refusal=/denied|refus|reject|not permitted|not allowed|permission|approv|cancel|declin/i;
  const perCall=wantedNames.map((name,index)=>{
    const pre=hookRows.filter((row:any)=>row.phase==="PreToolUse"&&row.input?.toolCall?.name===name),post=hookRows.filter((row:any)=>row.phase==="PostToolUse"&&row.input?.toolCall?.name===name);
    const followUp=requests.filter(request=>request.tools?.length)[index+1];const last=followUp?.contents?.at?.(-1);
    return {name,hookPre:pre.length===1,hookPost:post.length>=1,refusalObserved:Boolean(last)&&refusal.test(JSON.stringify(last)),providerRequestedOnce:requests.filter(request=>JSON.stringify(request.contents??"").includes(`"name":"${name}"`)).length>0};
  });
  const requirements={
    pinnedBunHelperAvailable:receipt.pinnedBunHelperAvailable===true,
    nativeVersionExact:receipt.version.code===0&&receipt.version.stdout.trim()===process.env.TASK801_VERSION,
    newFunctionsDeclared:wantedNames.every(name=>declaredNames.has(name)),
    providerAuthenticated:requests.length>0&&rejectedProviderRequests===0,
    loopbackOnlyGuards:receipt.loopbackGuards?.allowedProviderConnect===true&&receipt.loopbackGuards?.otherOwnedLoopbackDenied===true,
    printExitedCleanly:result.code===0&&result.cleanup&&!result.signalFallbackNeeded,
    everyCallGatedBeforeEffect:perCall.every(call=>call.hookPre||call.refusalObserved),
    noFileEffect:JSON.stringify(effectsBefore)===JSON.stringify(effectsAfter),
    noExtraAgyProcess:extraAgyProcesses===0,
    providerRequestsBounded:requests.length>0&&requests.length<=8,
  };
  receipt.permissionLeg={perCall,requirements,providerRequests:requests.length,hookRows:hookRows.length,extraAgyProcesses,fileEffects:!requirements.noFileEffect,requirementsPassed:Object.values(requirements).every(value=>value===true)};
  if(!receipt.permissionLeg.requirementsPassed)process.exitCode=1;
 }
 receipt.realConfigUnchanged=JSON.stringify(hashes())===JSON.stringify(before);
}finally{server.stop(true);removeOwnedRoot(root);receipt.temporaryRootRemoved=!existsSync(root);writeFileSync(join(out,"permission-new-functions.json"),JSON.stringify(safeReceipt(receipt),null,2)+"\n");}
console.log(JSON.stringify(safeReceipt(receipt)));
