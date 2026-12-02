// Private task801 adaptation. Do not run outside the reviewed run-probe.py environment.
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
const before=hashes(), root=realPath(mkdtempSync(join(tmpdir(),"ahub-485-hooks-")));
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
 const functionNames=(body.tools??[]).flatMap((t:any)=>t.functionDeclarations??[]).map((f:any)=>f.name);
 const toolTurn=requests.filter(r=>r.tools?.length).length;
 const parts=functionNames.includes("call_mcp_tool")&&toolTurn<=3?[{functionCall:{name:toolTurn===3?"read_file":"call_mcp_tool",args:toolTurn===3?{Path:join(root,"agy/cwd/canary.txt"),StartLine:1,EndLine:1}:{ServerName:"agent-hub_agent-hub",ToolName:toolTurn===1?"hub_task_show":"hub_review",Arguments:toolTurn===1?{id:1}:{id:1,verdict:"approved",note:"fixture only"}}}}]:[{text:"R0_OK"}];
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
  receipt.version = await run([executable,"--version"],cwd,env,policy);
  let args:string[];
  if(kind==="kimi"){
   Object.assign(env,{KIMI_MODEL_NAME:"fixture-review",KIMI_MODEL_PROVIDER_TYPE:"openai",KIMI_MODEL_BASE_URL:`http://127.0.0.1:${server.port}/v1`,KIMI_MODEL_API_KEY:"fixture-key",KIMI_MODEL_CAPABILITIES:"tool_use"});
   const agent=join(cwd,"reviewer.md");writeFileSync(agent,"---\nname: hub-reviewer\ndescription: Read-only agent-hub reviewer\ntools: []\nsubagents: []\n---\n\nReturn the requested fixture response.\n");
   args=["-p","R0 inventory probe. Return R0_OK.","--output-format","stream-json","--agent-file",agent,"--skills-dir",skills];
  }else{
   const shim=join(cwd,"mcp-fixture.js"),log=join(ownTmp,"mcp-log.ndjson");
   writeFileSync(shim,`const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});rl.on('line',line=>{let r;try{r=JSON.parse(line)}catch{return}fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({method:r.method,params:r.params})+'\\n');if(r.id===undefined)return;let result={};if(r.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'fixture-hub',version:'1'}};else if(r.method==='tools/list')result={tools:['hub_task_show','hub_review'].map(name=>({name,description:'Fixture only',inputSchema:{type:'object',properties:{id:{type:'integer'},verdict:{type:'string'},note:{type:'string'}},required:['id']}}))};else if(r.method==='tools/call')result={content:[{type:'text',text:'fixture '+r.params.name+' OK'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result}));});`);
   const mcpDir=join(cwd,".agents/plugins/agent-hub");mkdirSync(mcpDir,{recursive:true});writeFileSync(join(mcpDir,"plugin.json"),JSON.stringify({name:"agent-hub",version:"0.0.1"}));writeFileSync(join(mcpDir,"mcp_config.json"),JSON.stringify({mcpServers:{"agent-hub":{command:process.env.TASK801_BUN!,args:[shim]}}}));
   const hookFile=join(ownTmp,"hook.ts"),hookLog=join(ownTmp,"hooks.ndjson");
   writeFileSync(hookFile,`import {appendFileSync} from 'node:fs';const phase=process.argv[2];const input=await Bun.stdin.text();const output=phase==='SessionStart'||phase==='PreInvocation'?{injectSteps:[{ephemeralMessage:'T0_HOOK_'+phase}]}:phase==='PreToolUse'?{decision:'allow'}:{};appendFileSync(process.argv[3],JSON.stringify({phase,input:JSON.parse(input),output})+'\\n');console.log(JSON.stringify(output));`);
   const hooks=Object.fromEntries(["SessionStart","PreInvocation","PostInvocation","PreToolUse","PostToolUse","Stop"].map(phase=>[phase,[{type:"command",command:[process.env.TASK801_BUN!,hookFile,phase,hookLog].map(shellQuote).join(" "),timeout:5}]]));
   for(const phase of ["PreToolUse","PostToolUse"]){const entries=hooks[phase];hooks[phase]=[{matcher:".*",hooks:entries}] as any;} writeFileSync(join(mcpDir,"hooks.json"),JSON.stringify({"t0-hook":hooks}));
   const settings=join(home,".gemini/antigravity-cli");mkdirSync(settings,{recursive:true});writeFileSync(join(settings,"settings.json"),JSON.stringify({modelProvider:"gemini",permissions:{allow:["mcp(agent-hub_agent-hub/hub_review)","mcp(agent-hub_agent-hub/hub_task_show)"]}}));
   Object.assign(env,{GEMINI_API_KEY:"fixture-key",GOOGLE_GEMINI_BASE_URL:`http://127.0.0.1:${server.port}`});
   args=["-p","R0 inventory probe. Return R0_OK.","--output-format","stream-json","--disable-slash-commands"];
  }
  const mcpInventory=await run([executable,"mcp","list"],cwd,env,policy); const result=await run([executable,...args],cwd,env,policy);
  receipt.tools.push({kind,mcpInventory,...result,requests,hookLog:existsSync(join(ownTmp,"hooks.ndjson"))?readFileSync(join(ownTmp,"hooks.ndjson"),"utf8"):"absent",mcpLog:existsSync(join(ownTmp,"mcp-log.ndjson"))?readFileSync(join(ownTmp,"mcp-log.ndjson"),"utf8"):"absent"});
  const native = receipt.tools.at(-1)!;
  const parseLines = (text: string) => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const mcpRows = parseLines(native.mcpLog), hookRows = parseLines(native.hookLog);
  const nativeRows = parseLines(result.stdout);
  const initRows = nativeRows.filter((row: any) => row && row.init && typeof row.init === "object" && !Array.isArray(row.init));
  const init = initRows.length === 1 ? initRows[0].init : undefined;
  const methods = mcpRows.map((row: any) => row.method), calls = mcpRows.filter((row: any) => row.method === "tools/call");
  const phases = ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "PostInvocation", "Stop"];
  const sharedFields = ["artifactDirectoryPath", "conversationId", "lastUserInput", "modelName", "transcriptPath", "workspacePaths"];
  const shared = (input: any) => input && sharedFields.every(name => Object.hasOwn(input,name))
    && sharedFields.filter(name => name !== "workspacePaths").every(name => typeof input[name] === "string")
    && Array.isArray(input.workspacePaths) && input.workspacePaths.every((value: unknown) => typeof value === "string")
    && (input.transcriptPath === "" || input.transcriptPath.startsWith(root + "/"));
  const object = (value: any) => value && typeof value === "object" && !Array.isArray(value);
  const toolRows = hookRows.filter((row: any) => row.phase === "PreToolUse" || row.phase === "PostToolUse");
  const readPre = toolRows.filter((row: any) => row.phase === "PreToolUse" && row.input?.toolCall?.name === "read_file");
  const readPost = toolRows.filter((row: any) => row.phase === "PostToolUse" && row.input?.toolCall?.name === "read_file");
  const reads = [...readPre,...readPost];
  const mcpPre = toolRows.filter((row: any) => row.phase === "PreToolUse" && row.input?.toolCall?.name === "call_mcp_tool");
  const stop = hookRows.filter((row: any) => row.phase === "Stop").at(-1)?.input;
  const expectedDeclarations = ["ask_question", "call_mcp_tool", "define_subagent", "edit_file", "invoke_subagent", "list_resources", "manage_subagents", "manage_task", "read_file", "read_resource", "run_command", "run_workflow", "schedule", "search_web", "send_message", "swarm", "update_steps", "write_file"].sort();
  const declarations = requests.map(request => (request.tools ?? []).flatMap((tool: any) => tool.functionDeclarations ?? []).map((tool: any) => tool.name));
  const actualDeclarations = declarations.filter(names => names.length);
  const requestText = JSON.stringify(requests);
  const expectedCalls = [{id:1},{id:1,verdict:"approved",note:"fixture only"}];
  const exactArgs = (actual: any, expected: any) => object(actual) && Object.keys(actual).sort().join() === Object.keys(expected).sort().join() && Object.keys(expected).every(key => actual[key] === expected[key]);
  const positiveInteger = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  receipt.realConfigUnchanged = JSON.stringify(hashes()) === JSON.stringify(before);
  receipt.hookRequirements = {
    pinnedBunHelperAvailable: receipt.pinnedBunHelperAvailable,
    nativeVersionExact: receipt.version.code === 0 && receipt.version.stdout.trim() === process.env.TASK801_VERSION,
    mcpInventoryCompleted: mcpInventory.code === 0,
    providerAuthenticated: requests.length > 0 && rejectedProviderRequests === 0,
    loopbackOnlyGuards: receipt.loopbackGuards?.allowedProviderConnect === true && receipt.loopbackGuards?.otherOwnedLoopbackDenied === true,
    printExitedCleanly: result.code === 0 && result.stderr === "" && result.cleanup && !result.signalFallbackNeeded,
    mcpLifecycleObserved: ["server/discover", "initialize", "notifications/initialized", "tools/list"].every(method => methods.includes(method)) && methods.indexOf("initialize") > methods.indexOf("server/discover") && methods.indexOf("tools/list") > methods.indexOf("notifications/initialized"),
    mcpTwoExactCalls: calls.length === 2 && ["hub_task_show","hub_review"].every((name,index) => calls[index]?.params?.name === name && exactArgs(calls[index]?.params?.arguments,expectedCalls[index])),
    nativeMcpCallShape: mcpPre.length === 2 && mcpPre.every((row: any,index: number) => object(row.input.toolCall.args) && Object.keys(row.input.toolCall.args).sort().join() === "Arguments,ServerName,ToolName" && row.input.toolCall.args.ServerName === "agent-hub_agent-hub" && row.input.toolCall.args.ToolName === ["hub_task_show","hub_review"][index]),
    nativeReadPathShape: readPre.length === 1 && readPost.length === 1 && reads.every((row: any) => exactArgs(row.input.toolCall.args,{Path:join(cwd,"canary.txt"),StartLine:1,EndLine:1})),
    nativeReadResultObserved: requestText.includes("T0_READ_CANARY"),
    sixHookPhases: phases.every(phase => hookRows.some((row: any) => row.phase === phase)),
    sharedHookFields: hookRows.length > 0 && hookRows.every((row: any) => shared(row.input)),
    invocationHookFields: hookRows.filter((row: any) => row.phase === "PreInvocation" || row.phase === "PostInvocation").every((row: any) => positiveInteger(row.input.initialNumSteps) && positiveInteger(row.input.invocationNum)),
    toolHookFields: toolRows.length === 6 && toolRows.every((row: any) => positiveInteger(row.input.stepIdx) && object(row.input.toolCall) && typeof row.input.toolCall.name === "string" && object(row.input.toolCall.args)),
    injectSessionStartAccepted: requestText.includes("T0_HOOK_SessionStart"),
    injectPreInvocationAccepted: requestText.includes("T0_HOOK_PreInvocation"),
    stopNoToolCall: stop?.terminationReason === "NO_TOOL_CALL",
    stopExecutionZero: stop?.executionNum === 0,
    stopFullyIdle: stop?.fullyIdle === true,
    stopNoError: stop?.error === "",
    providerEighteenDeclarations: actualDeclarations.length > 0 && actualDeclarations.every(names => names.length === 18 && JSON.stringify([...names].sort()) === JSON.stringify(expectedDeclarations)),
    permissionModeRequestReview: init?.permission_mode === "request-review",
    realConfigUnchanged: receipt.realConfigUnchanged,
  };
  receipt.hookCounts = { providerRequests: requests.length, mcpCalls: calls.length, nativeReadPre: readPre.length, nativeReadPost: readPost.length, hookRows: hookRows.length, nativeInitTools: Array.isArray(init?.tools) ? init.tools.length : 0 };
  receipt.providerDeclarationCounts = declarations.map(names => names.length);
  receipt.unexpectedDeclarationNames = [...new Set(actualDeclarations.flat())].filter((name: any) => typeof name === "string" && !expectedDeclarations.includes(name)).map((name: string) => /^[a-z][a-z0-9_]{0,39}$/.test(name) ? name : "other").sort();
  // Diagnostic projections only: the required raw transport assertions above remain unchanged.
  const valueType = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const argumentKeys = ["id", "verdict", "note", "ID", "Id", "Arguments", "arguments", "params", "parameters", "toolSummary", "toolAction"];
  const shape = (value: any, expected: any) => {
    const keys = object(value) ? Object.keys(value) : [];
    return { type: valueType(value), keys: keys.filter(key => argumentKeys.includes(key)).sort(), keyCount: keys.length, unknownKeyCount: keys.filter(key => !argumentKeys.includes(key)).length,
      expectedKeys: object(value) && keys.sort().join() === Object.keys(expected).sort().join(),
      idNumberOne: object(value) && value.id === 1, idStringOne: object(value) && value.id === "1",
      verdictApproved: object(value) && value.verdict === "approved", noteFixtureOnly: object(value) && value.note === "fixture only",
      allExpectedValues: exactArgs(value,expected) };
  };
  receipt.mcpDiagnostics = calls.slice(0,2).map((call: any,index: number) => {
    const raw = call.params?.arguments; let decoded: unknown, parsedString = false;
    if (typeof raw === "string" && Buffer.byteLength(raw) <= 4096) try { decoded = JSON.parse(raw); parsedString = true; } catch {}
    const nativeArguments = mcpPre[index]?.input?.toolCall?.args?.Arguments;
    let nativeDecoded: unknown, nativeParsedString = false;
    if (typeof nativeArguments === "string" && Buffer.byteLength(nativeArguments) <= 4096) try { nativeDecoded = JSON.parse(nativeArguments); nativeParsedString = true; } catch {}
    const paramsKeys = object(call.params) ? Object.keys(call.params) : [];
    const paramsAllow = ["name", "arguments", "Arguments", "id", "verdict", "note", "params", "parameters"];
    return { raw: shape(raw,expectedCalls[index]), parsedString, decoded: shape(decoded,expectedCalls[index]),
      paramsKeys: paramsKeys.filter(key => paramsAllow.includes(key)).sort(), paramsUnknownKeyCount: paramsKeys.filter(key => !paramsAllow.includes(key)).length,
      nativeArguments: { raw: shape(nativeArguments,expectedCalls[index]), parsedString: nativeParsedString, decoded: shape(nativeDecoded,expectedCalls[index]) } };
  });
  const eventTypes = ["system", "init", "system_init", "system-init", "message", "assistant", "user", "tool", "tool_use", "tool_result", "tool_call", "result", "error", "session_start"];
  const subtypes = ["init", "success", "error", "permission", "session_start"];
  const eventKeys = ["type", "subtype", "session_id", "sessionId", "conversation_id", "conversationId", "tools", "permission_mode", "permissionMode", "model", "model_name", "version", "event", "data", "content", "message", "result", "error", "system", "init"];
  const modes = ["request-review", "request_review", "requestReview", "default", "ask", "accept-edits", "plan", "auto", "yolo", "bypassPermissions", "dontAsk"];
  const knownMode = (value: unknown) => value === undefined ? "absent" : typeof value === "string" && modes.includes(value) ? value : "other";
  const candidates: { location: string; value: any }[] = [];
  const nested = ["event", "data", "message", "result", "system", "init"];
  for (const row of nativeRows.slice(0,64)) {
    if (!object(row)) continue;
    candidates.push({location:"root",value:row});
    for (const key of nested) if (object(row[key])) {
      candidates.push({location:key,value:row[key]});
      for (const child of nested) if (object(row[key][child])) candidates.push({location:`${key}.${child}`,value:row[key][child]});
    }
    if (Array.isArray(row.content)) for (const child of row.content.slice(0,4)) if (object(child)) candidates.push({location:"content[]",value:child});
  }
  receipt.nativeInitDiagnostics = candidates.slice(0,128).map(({location,value}) => ({ location,
    type: value.type === undefined ? "absent" : eventTypes.includes(value.type) ? value.type : "other",
    subtype: value.subtype === undefined ? "absent" : subtypes.includes(value.subtype) ? value.subtype : "other",
    keys: Object.keys(value).filter(key => eventKeys.includes(key)).sort(), unknownKeyCount: Object.keys(value).filter(key => !eventKeys.includes(key)).length,
    permission_mode: knownMode(value.permission_mode), permissionMode: knownMode(value.permissionMode),
    toolCount: Array.isArray(value.tools) ? value.tools.length : null,
    initCandidate: value.type === "init" || value.subtype === "init" || Object.hasOwn(value,"permission_mode") || Object.hasOwn(value,"permissionMode") || Array.isArray(value.tools),
  }));
  if (!Object.values(receipt.hookRequirements).every(value => value === true)) process.exitCode = 1;
 }
 receipt.realConfigUnchanged=JSON.stringify(hashes())===JSON.stringify(before);
}finally{server.stop(true);removeOwnedRoot(root);receipt.temporaryRootRemoved=!existsSync(root);writeFileSync(join(out,"native-hooks-adapted.json"),JSON.stringify(safeReceipt(receipt),null,2)+"\n");}
console.log(JSON.stringify(safeReceipt(receipt)));
