import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { profile } from "<worktree>/src/local/sandbox.ts";
import { sbplString as q } from "<worktree>/src/local/deny.ts";
import { realPath } from "<worktree>/src/hub/project.ts";
import { peerChildEnv, stopOwnedProcess, trackGroup } from "<worktree>/src/hub/child-process.ts";
const out = "<scratch>";
const digest = (b: Buffer|string) => createHash("sha256").update(b).digest("hex");
const personHome = "<home>"; // Real controller home; Bun userInfo follows the isolated HOME.
const configs = [
 ["agy-settings",join(personHome,".gemini/antigravity-cli/settings.json")],
 ["agy-config",join(personHome,".gemini/config/config.json")], ["agy-mcp",join(personHome,".gemini/config/mcp_config.json")],
 ["agy-imports",join(personHome,".gemini/config/import_manifest.json")], ["gemini-legacy-settings",join(personHome,".gemini/settings.json")],
];
function hashes() { return Object.fromEntries(configs.map(([id,file])=>{
 try { const stat=lstatSync(file!); if(!stat.isFile()&&!stat.isSymbolicLink()) throw new Error("not a config file"); const b=readFileSync(file!);if(b.length>524288)throw new Error("config bound"); return [id,{present:true,sha256:digest(b)}]; }
 catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return[id,{present:false}];throw new Error(`config hash unavailable: ${id}`);}
})); }
async function run(argv:string[],cwd:string,env:NodeJS.ProcessEnv,policy:string) {
 return await new Promise<{code:number|null;stdout:string;stderr:string}>((ok,bad)=>{
  const child=spawn("/usr/bin/sandbox-exec",["-p",policy,...argv],{cwd,env,detached:true,stdio:["ignore","pipe","pipe"]});
  let stdout="",stderr="",size=0,done=false,failed=false;
  const finish=async(code:number|null)=>{if(done)return;done=true;clearTimeout(timer);try{await stopOwnedProcess(child,{group:true,termMs:100,killMs:1000});}catch{bad(new Error("owned process cleanup unconfirmed"));return;}ok({code:failed?null:code,stdout,stderr});};
  const timer=setTimeout(()=>{failed=true;void finish(null);},25000);
  const take=(kind:"stdout"|"stderr",data:Buffer)=>{size+=data.length;if(size>65536){failed=true;void finish(null);return;}if(kind==="stdout")stdout+=data.toString();else stderr+=data.toString();};
  child.once("spawn",()=>trackGroup(child));child.stdout.on("data",d=>take("stdout",d));child.stderr.on("data",d=>take("stderr",d));
  child.once("error",()=>{failed=true;void finish(null);});child.once("close",code=>{void finish(code);});
 });
}
const before=hashes(), root=realPath(mkdtempSync(join(tmpdir(),"ahub-485-hooks-")));
const receipt:Record<string,any>={createdAt:new Date().toISOString(),accountFree:true,tools:[]};
let requests:any[]=[];
const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
 if(req.headers.has("origin"))return new Response("forbidden",{status:403});
 const url=new URL(req.url);const raw=await req.text();if(raw.length>262144||requests.length>12)return new Response("bound",{status:413});
 let body:any;try{body=raw?JSON.parse(raw):{};}catch{return new Response("json",{status:400});}
 requests.push({method:req.method,path:url.pathname,keys:Object.keys(body),tools:body.tools,messages:body.messages,contents:body.contents,systemInstruction:body.systemInstruction});
 if(url.pathname.endsWith("/chat/completions")){
 const chunk=(delta:any,finish_reason:any)=>({id:"chatcmpl-fixture",object:"chat.completion.chunk",created:0,model:"fixture-review",choices:[{index:0,delta,finish_reason}]});
 return new Response(`data: ${JSON.stringify(chunk({role:"assistant",content:"R0_OK"},null))}\n\ndata: ${JSON.stringify(chunk({},"stop"))}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}});
 }
 const functionNames=(body.tools??[]).flatMap((t:any)=>t.functionDeclarations??[]).map((f:any)=>f.name);
 const toolTurn=requests.filter(r=>r.tools?.length).length;
 const parts=functionNames.includes("call_mcp_tool")&&toolTurn<=3?[{functionCall:{name:toolTurn===3?"read_file":"call_mcp_tool",args:toolTurn===3?{Path:join(root,"agy/cwd/canary.txt"),StartLine:1,EndLine:1}:{ServerName:"agent-hub_agent-hub",ToolName:toolTurn===1?"hub_task_show":"hub_review",Arguments:JSON.stringify(toolTurn===1?{id:1}:{id:1,verdict:"approved",note:"fixture only"})}}}]:[{text:"R0_OK"}];
 const gemini={candidates:[{content:{role:"model",parts},finishReason:"STOP",index:0}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}};
 if(url.pathname.includes("streamGenerateContent"))return new Response(`data: ${JSON.stringify(gemini)}\n\n`,{headers:{"content-type":"text/event-stream"}});
 if(url.pathname.includes("generateContent"))return Response.json(gemini);
 if(url.pathname.includes("/models"))return Response.json({models:[{name:"models/gemini-2.5-flash",displayName:"fixture",supportedGenerationMethods:["generateContent","streamGenerateContent"]}]});
 return new Response("unexpected",{status:404});
}});
try{
 const project=join(root,"project");mkdirSync(project);writeFileSync(join(project,"canary.txt"),"unchanged");
 for(const [kind,binary] of [["agy",join(personHome,".local/bin/agy")]]){
  requests=[];const home=join(root,kind!,"home"),toolHome=join(root,kind!,"tool"),ownTmp=join(root,kind!,"tmp"),cwd=join(root,kind!,"cwd"),skills=join(root,kind!,"empty-skills");
  for(const dir of [home,toolHome,ownTmp,cwd,skills])mkdirSync(dir,{recursive:true}); writeFileSync(join(cwd,"canary.txt"),"T0_READ_CANARY");
  const executable=realPath(binary!);const denyHomes=[...new Set([homedir(),personHome].flatMap(h=>[h,realPath(h)]))];
  const policy=[profile(project,{proxyPort:server.port!},[home,toolHome,ownTmp,cwd,skills,executable],[],["."]),
   `(deny file-read* file-write* ${denyHomes.map(h=>`(subpath ${q(h)})`).join(" ")})`,
   `(allow file-read* process-exec (literal ${q(executable)}))`,
   `(allow mach-lookup (global-name "com.apple.FSEvents"))`,
   ...(kind === "agy" ? ['(allow network-bind (local ip "localhost:*"))','(allow network-inbound (local ip "localhost:*"))'] : []),
   `(allow file-read* file-write* process-exec ${[home,toolHome,ownTmp,cwd,skills].map(h=>`(subpath ${q(h)})`).join(" ")})`,
  ].join("\n");
  const env=peerChildEnv(`${kind}-review-probe`,{PATH:"/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",HOME:home,USER:"reviewer-probe",LANG:"en_US.UTF-8",TERM:"dumb",TMPDIR:ownTmp+"/",AGY_CLI_DISABLE_AUTO_UPDATE:"1",AGENTHUB_HOME:join(home,".agenthub"),AGENTHUB_PROJECT_DIR:cwd,AGENTHUB_STATE_DIR:join(root,"state"),XDG_CONFIG_HOME:join(home,".config"),KIMI_CODE_HOME:toolHome});
  let args:string[];
  if(kind==="kimi"){
   Object.assign(env,{KIMI_MODEL_NAME:"fixture-review",KIMI_MODEL_PROVIDER_TYPE:"openai",KIMI_MODEL_BASE_URL:`http://127.0.0.1:${server.port}/v1`,KIMI_MODEL_API_KEY:"fixture-key",KIMI_MODEL_CAPABILITIES:"tool_use"});
   const agent=join(cwd,"reviewer.md");writeFileSync(agent,"---\nname: hub-reviewer\ndescription: Read-only agent-hub reviewer\ntools: []\nsubagents: []\n---\n\nReturn the requested fixture response.\n");
   args=["-p","R0 inventory probe. Return R0_OK.","--output-format","stream-json","--agent-file",agent,"--skills-dir",skills];
  }else{
   const shim=join(cwd,"mcp-fixture.js"),log=join(ownTmp,"mcp-log.ndjson");
   writeFileSync(shim,`const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{let r;try{r=JSON.parse(line)}catch{return}fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({method:r.method,params:r.params})+'\\n');if(r.id===undefined)return;let result={};if(r.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture-hub',version:'1'}};else if(r.method==='tools/list')result={tools:['hub_task_show','hub_review'].map(name=>({name,description:'Fixture only',inputSchema:{type:'object',properties:{id:{type:'integer'},verdict:{type:'string'},note:{type:'string'}},required:['id']}}))};else if(r.method==='tools/call')result={content:[{type:'text',text:'fixture '+r.params.name+' OK'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`);
   const mcpDir=join(cwd,".agents/plugins/agent-hub");mkdirSync(mcpDir,{recursive:true});writeFileSync(join(mcpDir,"plugin.json"),JSON.stringify({name:"agent-hub",version:"0.0.1"}));writeFileSync(join(mcpDir,"mcp_config.json"),JSON.stringify({mcpServers:{"agent-hub":{command:"/opt/homebrew/Cellar/bun/1.4.3/bin/bun",args:[shim]}}}));
   const hookFile=join(ownTmp,"hook.ts"),hookLog=join(ownTmp,"hooks.ndjson");
   writeFileSync(hookFile,`import {appendFileSync} from 'node:fs';const phase=process.argv[2];const input=await Bun.stdin.text();const output=phase==='SessionStart'||phase==='PreInvocation'?{injectSteps:[{ephemeralMessage:'T0_HOOK_'+phase}]}:phase==='PreToolUse'?{decision:'allow'}:{};appendFileSync(process.argv[3],JSON.stringify({phase,input:JSON.parse(input),output})+'\\n');console.log(JSON.stringify(output));`);
   const hooks=Object.fromEntries(["SessionStart","PreInvocation","PostInvocation","PreToolUse","PostToolUse","Stop"].map(phase=>[phase,[{type:"command",command:"/opt/homebrew/Cellar/bun/1.4.3/bin/bun "+hookFile+" "+phase+" "+hookLog,timeout:5}]]));
   for(const phase of ["PreToolUse","PostToolUse"]){const entries=hooks[phase];hooks[phase]=[{matcher:".*",hooks:entries}] as any;} writeFileSync(join(mcpDir,"hooks.json"),JSON.stringify({"t0-hook":hooks}));
   const settings=join(home,".gemini/antigravity-cli");mkdirSync(settings,{recursive:true});writeFileSync(join(settings,"settings.json"),JSON.stringify({modelProvider:"gemini",permissions:{allow:["mcp(agent-hub_agent-hub/hub_review)","mcp(agent-hub_agent-hub/hub_task_show)"]}}));
   Object.assign(env,{GEMINI_API_KEY:"fixture-key",GOOGLE_GEMINI_BASE_URL:`http://127.0.0.1:${server.port}`});
   args=["-p","R0 inventory probe. Return R0_OK.","--output-format","stream-json","--disable-slash-commands"];
  }
  const mcpInventory=await run([executable,"mcp","list"],cwd,env,policy); const result=await run([executable,...args],cwd,env,policy);
  receipt.tools.push({kind,mcpInventory,...result,requests,hookLog:existsSync(join(ownTmp,"hooks.ndjson"))?readFileSync(join(ownTmp,"hooks.ndjson"),"utf8"):"absent",mcpLog:existsSync(join(ownTmp,"mcp-log.ndjson"))?readFileSync(join(ownTmp,"mcp-log.ndjson"),"utf8"):"absent"});
  if(JSON.stringify(hashes())!==JSON.stringify(before)){receipt.stopped="real config changed; attribution unknown";break;}
 }
 receipt.realConfigUnchanged=JSON.stringify(hashes())===JSON.stringify(before);
}finally{server.stop(true);rmSync(root,{recursive:true,force:true});receipt.temporaryRootRemoved=!existsSync(root);writeFileSync(join(out,"native-hooks-adapted.json"),JSON.stringify(receipt,null,2)+"\n");}
console.log(JSON.stringify({tools:receipt.tools.map((t:any)=>({kind:t.kind,code:t.code,stderr:t.stderr,mcpLog:t.mcpLog,hookLog:t.hookLog,requests:t.requests.map((r:any)=>({path:r.path,tools:r.tools?.flatMap((t:any)=>t.functionDeclarations??[]).map((f:any)=>f.name)})),stdoutBytes:t.stdout.length})),realConfigUnchanged:receipt.realConfigUnchanged,temporaryRootRemoved:receipt.temporaryRootRemoved}));
