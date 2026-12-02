// Proposed private manual proof. Controller enablement and actual execution require root review.
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
const ROOT = process.env.TASK801_ROOT!, WT = process.env.TASK801_WT!, BUN = process.env.TASK801_BUN!, AGY = process.env.TASK801_AGY!, OUTPUT = process.env.TASK801_OUTPUT!;
const MAX_TURNS = 4;
const VERSION = process.env.TASK801_VERSION!, ORIGINALS = process.env.TASK801_ORIGINALS!;
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
function need(ok: unknown, code: string): asserts ok { if (!ok) throw new Error(`task801 ${code}`); }
need(process.env.TASK801_EXECUTE === "root-approved" && ROOT && WT && BUN && AGY && OUTPUT && /^[0-9]+\.[0-9]+\.[0-9]+$/.test(VERSION ?? "") && ORIGINALS,"reviewed_controller_environment_required");
const sourceImport = (file: string) => import(pathToFileURL(join(WT,file)).href);
const originals = [
  ["cli681","agent-hub-681/cli-surface.ts","2d0f8c64d2753f3b5833c8aa4db14e82f28dab215891bf0f6bf0aff531901a5d"],
  ["hooks681","agent-hub-681/native-hooks-adapted.ts","4dc00169c8b9f4dde6e94af2a555244d2e14d354d0da237dbed38a677ad890f2"],
  ["tui681","agent-hub-681/tui-actual.ts","1ec5866492dc2ce4ae3a0f9be6cc2b7b1823d420ba9f2e7b649c3e8e8eb393ab"],
  ["launcher684","agent-hub-684/probe.ts","de9807cf407d0cd08eec7bf06416018913e2a65f73913778e527c83aace90e20"],
] as const;
function originalHashes(): Record<string,string> {
  return Object.fromEntries(originals.map(([label,file,expected]) => { const actual=sha(readFileSync(join(ORIGINALS,file))); need(actual===expected,"original_producer_changed"); return [label,actual]; }));
}
const sourceHead = execFileSync("/usr/bin/git",["-C",WT,"rev-parse","HEAD"],{env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_OPTIONAL_LOCKS:"0"},timeout:5000,encoding:"utf8"}).trim();
need(/^[a-f0-9]{40}$/.test(sourceHead),"source_head_unknown");
execFileSync("/usr/bin/git",["-C",WT,"diff","--quiet","--no-ext-diff","--no-textconv","HEAD","--","src","templates/routing.toml","package.json","bun.lock",".bun-version","plugins/agent-hub/server.js"],{env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_OPTIONAL_LOCKS:"0"},timeout:5000,stdio:"ignore"});
const binding = { sourceHead, bundle:sha(readFileSync(join(WT,"plugins/agent-hub/server.js"))), nativeSha256:sha(readFileSync(AGY)),
  correctedHooks:sha(readFileSync(join(OUTPUT,"native-hooks.ts"))), originalProducers:originalHashes(),
  privateFiles:Object.fromEntries(["interactive-bridge.ts","interactive-session.ts","tmux-session.ts","tmux-helper-control.ts","launcher-nonce.ts","runtime.ts","run-probe.py"].map(file=>[file,sha(readFileSync(join(OUTPUT,file)))])) };
need(binding.nativeSha256===process.env.TASK801_EXPECTED_SHA256,"native_binary_changed");
need(binding.correctedHooks==="bf657c737c0ebf1db2d872b29dddb9952356fd24c486c3f3b2ce4b4b1c8b684c","corrected_hooks_binding_changed");

// Installed BEFORE daemon imports. This is an extra host guard, not a claim of full host networking confinement.
const originalFetch = globalThis.fetch, ports = new Set<number>(); let externalFetchAttempts=0, unrelatedLoopbackAttempts=0;
function allowFetch(value: string | URL | Request): void {
  const url=new URL(typeof value==="string" || value instanceof URL ? value : value.url);
  if(!["127.0.0.1","localhost","[::1]"].includes(url.hostname)){externalFetchAttempts++;throw new Error("task801 host_external_fetch_refused");}
  if(!ports.has(Number(url.port)) || Number(url.port)===4600){unrelatedLoopbackAttempts++;throw new Error("task801 unrelated_loopback_refused");}
}
const guarded = ((value: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => { try { allowFetch(value); } catch { return Promise.reject(new Error("task801 host_fetch_refused")); } return originalFetch(value,init); }) as typeof fetch;
guarded.preconnect = ((value: string | URL) => { allowFetch(value); return originalFetch.preconnect(value); }) as typeof fetch.preconnect;
globalThis.fetch=guarded;
const { assertEnvironment, guardPolicy, runOwned, safeReceipt } = await import("./runtime.ts");
assertEnvironment();

async function main(): Promise<void> {
  let session: any, daemon: any, registry: any, client: any, projectId: string | undefined, instanceId: string | undefined;
  let provider: ReturnType<typeof Bun.serve> | undefined, observer: ReturnType<typeof watch> | undefined;
  let fixtureTrustFile: string | undefined;
  const flags: Record<string,boolean> = {}, counts: Record<string,number> = {}, cleanup: Record<string,boolean> = {};
  const project=process.env.AGENTHUB_PROJECT_DIR!, stateDir=process.env.AGENTHUB_STATE_DIR!, home=process.env.HOME!, family=process.env.AGENTHUB_HOME!, ownTmp=process.env.TMPDIR!;
  const nonce=`T0_LAUNCHER_NONCE_${randomUUID()}`; // RAM-only producer secret; never placed in argv, env, prompt or receipt.
  const providerDeclarationCounts:number[]=[];
  const providerDeclarationNames:string[][]=[];
  let requests=0,mcpCalls=0,nonceObserved=false,replySent=0,providerDenied=0,stage="setup",failureCode="none",failureClass="none",failureSha256=sha("");
  try {
    const [{DEFAULT_CONFIG,startDaemon},{Registry},{ControlClient},{writeTrust,readTrust,assessVersion},{processSignature},{profile},{sbplString:q},{realPath},{shellQuote},{agyMcpReady},{OwnedInteractive}] = await Promise.all([
      sourceImport("src/hub/daemon.ts"),sourceImport("src/hub/registry.ts"),sourceImport("src/hub/control-client.ts"),sourceImport("src/adapters/compat.ts"),sourceImport("src/pi/process-signature.ts"),
      sourceImport("src/local/sandbox.ts"),sourceImport("src/local/deny.ts"),sourceImport("src/hub/project.ts"),sourceImport("src/cli/shell-quote.ts"),sourceImport("src/cli/agy-mcp.ts"),import("./tmux-session.ts"),
    ]);
    stage="configuration";
    for(const folder of [project,stateDir,home,ownTmp,join(project,".agenthub")]) mkdirSync(folder,{recursive:true,mode:0o700});
    execFileSync("/usr/bin/git",["-c","core.fsmonitor=false","-C",project,"init","--quiet"],{env:{...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"},timeout:5000,stdio:"ignore"});
    const routing=readFileSync(join(WT,"templates/routing.toml"),"utf8").replace(/^pii_screen = .*$/m,'pii_screen = "off"').replace(/^pi_backend = "mlx"$/gm,'pi_backend = "dgx"');
    need(routing.includes('pii_screen = "off"') && !/^pi_backend = "mlx"$/m.test(routing),"routing_not_disabled");
    writeFileSync(join(project,".agenthub/routing.toml"),routing,{mode:0o600});
    const config={...DEFAULT_CONFIG,batch_ms:0,roster:{...DEFAULT_CONFIG.roster,agy:true},memory:{...DEFAULT_CONFIG.memory,enabled:false,native:false,sync_interval_min:0},
      inference:{...DEFAULT_CONFIG.inference,enabled:false,triage:false},omniroute:{urls:[],access_hosts:[]},mlx:{...DEFAULT_CONFIG.mlx,enabled:false},pi:{...DEFAULT_CONFIG.pi,enabled:false,auto_start:false,backend:"auto"},
      snapshots:{...DEFAULT_CONFIG.snapshots,enabled:false},research:{enabled:false},specs:{...DEFAULT_CONFIG.specs,enabled:false},approvals:{...DEFAULT_CONFIG.approvals,notify:false},start:{agents:[]},terminal:{open:[]},schedules:[],folder_triggers:[],corpus:{paths:[]},peers:{}};
    writeFileSync(join(project,".agenthub/config.json"),JSON.stringify(config),{mode:0o600});
    stage="fixture_trust";
    const fresh=lstatSync(family);need(fresh.isDirectory()&&!fresh.isSymbolicLink()&&fresh.uid===process.getuid?.()&&(fresh.mode&0o777)===0o700,"fixture_trust_home_invalid");
    fixtureTrustFile=join(realPath(family),"agent-compat.json");need(!existsSync(fixtureTrustFile),"fixture_trust_not_fresh");
    writeTrust("agy",VERSION,false,fixtureTrustFile);
    const trust=readTrust(fixtureTrustFile),verdict=assessVersion("agy",VERSION,trust);
    need(trust.length===1&&verdict.ok&&verdict.state==="trusted","fixture_exact_trust_not_bound");flags.fixtureOnlyExactTrust=true;
    need(!assessVersion("agy",VERSION,[]).ok,"stock_policy_changed_before_qualification");flags.stockGateStillRefuses=true;
    const trustStat=lstatSync(fixtureTrustFile);need(trustStat.isFile()&&!trustStat.isSymbolicLink()&&trustStat.uid===process.getuid?.()&&(trustStat.mode&0o777)===0o600,"fixture_trust_mode_invalid");
    stage="registry";
    registry=new Registry(join(family,"registry.db"));const registered=registry.register(project,stateDir);projectId=registered.id;instanceId=randomUUID();
    need(registered.root===realPath(project)&&registered.stateDir===stateDir,"registry_scope_changed");
    stage="daemon_start";
    daemon=await startDaemon({cwd:project,stateDir,projectId,instanceId,controlPort:0,codexAppPort:0,codexProxyPort:0,switchyardPort:0,configWatch:false,config,memorySyncTrigger:()=>{}});
    const signature=processSignature(process.pid);need(typeof signature==="string"&&signature.length>0,"owned_process_signature_unknown");
    need(daemon.port!==4600&&registry.claim(projectId,instanceId,process.pid,signature),"scratch_daemon_claim_failed");ports.add(daemon.port);
    daemon.bus.preface("agy",`Launcher MCP readback marker: ${nonce}`);
    daemon.bus.tap(()=>session?.notify());
    provider=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
      const url=new URL(req.url),keys=[req.headers.get("x-goog-api-key"),url.searchParams.get("key"),req.headers.get("authorization")?.replace(/^Bearer /,"")].filter(value=>value!==null&&value!==undefined);
      if(req.headers.has("origin")||!keys.length||keys.some(value=>value!=="fixture-key")){providerDenied++;return new Response("fixture request refused",{status:403});}
      if(requests>=40)return new Response("bound",{status:413});
      const reader=req.body?.getReader(),chunks:Uint8Array[]=[];let bytes=0;
      if(reader)for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>262144){await reader.cancel();return new Response("bound",{status:413});}chunks.push(part.value);}
      let body:any;try{body=bytes?JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks,bytes))):{};}catch{return new Response("json",{status:400});}
      requests++;
      // This observation precedes this request's fixture response. Nonce must arrive after the one MCP request.
      if(mcpCalls>0&&JSON.stringify(body).includes(nonce))nonceObserved=true;
      session?.notify();
      if(url.pathname.endsWith("/models"))return Response.json({models:[{name:"models/gemini-3.1-flash-lite-preview",displayName:"fixture",supportedGenerationMethods:["generateContent","streamGenerateContent"]}]});
      const declarations=(body.tools??[]).flatMap((tool:any)=>tool.functionDeclarations??[]);providerDeclarationCounts.push(declarations.length);providerDeclarationNames.push(declarations.slice(0,24).map((tool:any)=>typeof tool.name==="string"&&/^[a-z][a-z0-9_]{0,39}$/.test(tool.name)?tool.name:"other").sort());let parts:unknown[];
      if(declarations.some((tool:any)=>tool.name==="call_mcp_tool")&&mcpCalls===0){mcpCalls++;parts=[{functionCall:{name:"call_mcp_tool",args:{ServerName:"agent-hub_agent-hub",ToolName:"hub_inbox",Arguments:{}}}}];}
      else {parts=[{text:"R0_LAUNCHER_OK"}];replySent++;}
      const result={candidates:[{content:{role:"model",parts},finishReason:"STOP",index:0}],usageMetadata:{promptTokenCount:1,candidatesTokenCount:1,totalTokenCount:2}};
      session?.notify();return url.pathname.includes("streamGenerateContent")?new Response(`data: ${JSON.stringify(result)}\n\n`,{headers:{"content-type":"text/event-stream"}}):Response.json(result);
    }});
    need(provider.port!==4600,"fixture_provider_port_refused");ports.add(provider.port!);
    stage="native_policy";
    const actual=realPath(AGY),pinnedBun=realPath(BUN),source=realPath(WT),personHomes=[...new Set([process.env.TASK801_REAL_HOME!,process.env.TASK801_REAL_HOME_TYPED!].flatMap(value=>[value,realPath(value)]))];
    const packageFile=join(WT,"node_modules/@staix/agent-mem/package.json"),packageRoot=realPath(dirname(packageFile)),package_=JSON.parse(readFileSync(packageFile,"utf8")),manifest=JSON.parse(readFileSync(join(WT,"package.json"),"utf8"));
    need(package_.name==="@staix/agent-mem"&&Bun.semver.satisfies(package_.version,manifest.dependencies["@staix/agent-mem"]),"first_party_pin_changed");
    const policy=[profile(project,{proxyPort:provider.port!},[home,ownTmp,actual,pinnedBun,source,packageRoot],[],["."]),
      `(deny file-read* file-write* ${personHomes.map(value=>`(subpath ${q(value)})`).join(" ")})`,
      `(allow file-read* process-exec (literal ${q(actual)}) (literal ${q(pinnedBun)}) (literal ${q(join(process.env.TASK801_PATH_BIN!,"bun"))}))`,
      `(allow file-read* (subpath ${q(source)}) (subpath ${q(packageRoot)}) (subpath ${q(stateDir)}))`,
      `(allow file-read* file-write* (subpath ${q(home)}) (subpath ${q(ownTmp)}))`,
      `(allow mach-lookup (global-name "com.apple.FSEvents"))`,
      `(allow network-bind (local ip "localhost:*"))`,`(allow network-inbound (local ip "localhost:*"))`,
      `(allow network-outbound (remote ip ${q(`localhost:${daemon.port}`)}))`].join("\n");
    const policyFile=join(ownTmp,"launcher-native.sb");writeFileSync(policyFile,policy,{mode:0o600});
    writeFileSync(join(process.env.TASK801_PATH_BIN!,"agy"),`#!/bin/sh\nexport AGY_CLI_DISABLE_AUTO_UPDATE=1\nexec /usr/bin/sandbox-exec -f ${shellQuote(policyFile)} ${shellQuote(actual)} "$@"\n`,{mode:0o700});
    const nativeEnv={...process.env,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1",GIT_OPTIONAL_LOCKS:"0",HOME:home,AGENTHUB_HOME:family,AMEM_HOME:process.env.AMEM_HOME!,AGENTHUB_PROJECT_DIR:project,AGENTHUB_STATE_DIR:stateDir,AGY_CLI_DISABLE_AUTO_UPDATE:"1",GEMINI_API_KEY:"fixture-key",GOOGLE_GEMINI_BASE_URL:`http://127.0.0.1:${provider.port}`,AGENTHUB_PEER_ID:"codex"};
    stage="policy_controls";
    await guardPolicy(policy,project,nativeEnv);flags.protectedHomeAndBinaryGuards=true;
    const helper=await runOwned(["bun","-e","process.stdout.write('TASK801_HELPER_OK')"],project,nativeEnv,policy);need(helper.code===0&&helper.stdout==="TASK801_HELPER_OK"&&helper.cleanup,"pinned_bun_helper_unavailable");flags.pinnedBunAvailable=true;
    const decoy=Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("owned decoy")});
    try {const code="import socket,sys; s=socket.socket(); s.settimeout(2); s.connect(('127.0.0.1',int(sys.argv[1]))); s.close()";
      const yes=await runOwned(["/usr/bin/python3","-c",code,String(provider.port)],project,nativeEnv,policy),no=await runOwned(["/usr/bin/python3","-c",code,String(decoy.port)],project,nativeEnv,policy);
      need(yes.code===0&&no.code!==0&&no.stderr.includes("Operation not permitted"),"loopback_policy_not_proven");flags.loopbackOnlyGuards=true;
    }finally{decoy.stop(true);}
    stage="native_version";
    const observedVersion=await runOwned([actual,"--version"],project,nativeEnv,policy);
    need(observedVersion.code===0&&observedVersion.stdout.trim()===VERSION&&observedVersion.cleanup,"actual_native_version_changed");
    const observedAdmission=assessVersion("agy",observedVersion.stdout.trim(),readTrust(fixtureTrustFile));
    need(observedAdmission.ok&&observedAdmission.state==="trusted","observed_fixture_admission_not_bound");flags.observedExactVersionTrusted=true;
    const other=join(project,".agents/plugins/other"),rules=join(project,".agents/rules");mkdirSync(other,{recursive:true});mkdirSync(rules,{recursive:true});writeFileSync(join(other,"plugin.json"),'{"name":"other"}',{mode:0o600});writeFileSync(join(rules,"r.md"),"fixture bystander",{mode:0o600});
    const bystander=[sha(readFileSync(join(other,"plugin.json"))),sha(readFileSync(join(rules,"r.md")))];
    const settings=join(home,".gemini/antigravity-cli");mkdirSync(settings,{recursive:true});writeFileSync(join(settings,"settings.json"),JSON.stringify({modelProvider:"gemini",permissions:{allow:["mcp(agent-hub_agent-hub/hub_inbox)"]}}),{mode:0o600});
    observer=watch(project,{recursive:true},()=>session?.notify());stage="launcher_start";
    session=new OwnedInteractive([BUN,"--no-install",join(WT,"src/cli/main.js"),"--live-test","--project",project,"agy"],project,nativeEnv,80000);
    await session.wait(()=>session.nativePid!==undefined);await session.observeOwnership();
    const managed=join(project,".agents/plugins/agent-hub");let managedLaunchId:string|undefined;
    await session.wait(()=>{
      try{if(JSON.stringify(readdirSync(managed).sort())!==JSON.stringify(["hooks.json","mcp_config.json","plugin.json"]))return false;
        const hooks=JSON.parse(readFileSync(join(managed,"hooks.json"),"utf8")),command=hooks["agent-hub"]?.SessionStart?.[0]?.command;
        const matched=typeof command==="string"&&/AGENTHUB_INSTANCE_ID='([A-Za-z0-9._:-]+)' AGENTHUB_LAUNCH_ID='([A-Za-z0-9._:-]+)'/.exec(command);
        if(!matched||matched[1]!==instanceId)return false;managedLaunchId=matched[2];
        return agyMcpReady({projectRoot:project,stateDir,serverJs:join(WT,"plugins/agent-hub/server.js"),hookScript:join(WT,"src/cli/facts-hook.ts"),peer:"agy",launchId:managedLaunchId,instanceId});
      }catch{return false;}
    });flags.threeManagedFilesBound=true;
    stage="onboarding";let mark=0,intro=false,privacy=false,trustFolder=false,ready=false;
    // Only public static labels observed in retained681 are actionable. Unknown screens time out as setup failure.
    for(let count=0;count<6&&!ready;count++){
      let state="";await session.wait(()=>{const text=session.text(mark);
        if(!intro&&text.includes("press Enter to continue"))state="intro";
        else if(!privacy&&text.includes("[x] Yes, I agree to help improve Antigravity CLI by allowing"))state="privacy_checked";
        else if(!privacy&&text.includes("[ ] Yes, I agree to help improve Antigravity CLI by allowing"))state="privacy_unchecked";
        else if(!trustFolder&&text.includes("> Yes, I trust this folder"))state="trust";
        else if(text.includes("Gemini API key")&&!text.includes("[x] Yes, I agree")&&!text.includes("> Yes, I trust this folder"))state="input_ready";
        return !!state;});
      mark=session.checkpoint();
      if(state==="intro"){intro=true;flags.introKeySent=true;session.write("\r");}
      else if(state==="privacy_checked"){flags.privacyToggleKeySent=true;session.write("\r");}
      else if(state==="privacy_unchecked"){privacy=true;flags.fixturePrivacyOptOutObserved=true;flags.doneKeysSent=true;session.write(String.fromCharCode(27)+"[B"+String.fromCharCode(27)+"[C\r");}
      else if(state==="trust"){trustFolder=true;flags.fixtureTrustKeySent=true;session.write("\r");}
      else ready=true;
    }
    need(ready,"setup_prompt_unknown");need(flags.fixturePrivacyOptOutObserved,"fixture_privacy_opt_out_unconfirmed");flags.knownReadinessObserved=true;
    stage="nonce_readback";const first=session.checkpoint();session.write("Fixture hello\r");
    await session.wait(()=>replySent>=1&&session.text().includes("R0_LAUNCHER_OK"));
    for(let turn=2;!nonceObserved&&turn<=MAX_TURNS;turn++){const sent=replySent;await session.wait(()=>/^\s*>\s*$/m.test(session.text()));session.write("Call hub_inbox once then finish.\r");await session.wait(()=>replySent>sent&&(nonceObserved||/^\s*>\s*$/m.test(session.text())));flags.hubToolsFromTurn=mcpCalls>0?turn:undefined;}
    if(nonceObserved)await session.wait(()=>replySent>=2&&daemon.bus.stateOf("agy")==="idle"&&session.text().includes("R0_LAUNCHER_OK"));
    need(nonceObserved&&mcpCalls===1,"nonce_not_observed_after_inbox");flags.nonceAfterInbox=true;
    need([...daemon.bus.peers.keys()].length===1&&daemon.bus.peers.has("agy")&&![...daemon.bus.peers.keys()].some((id:string)=>id.startsWith("agy~")),"canonical_agy_not_bound");flags.canonicalAgyOnly=true;
    await session.wait(()=>daemon.bus.stateOf("agy")==="idle"&&/^\s*>\s*$/m.test(session.text()));
    await session.observeOwnership();stage="normal_close";const closeAt=session.checkpoint();session.write("/exit\r");
    flags.normalExit=await session.normalExit();need(flags.normalExit,"native_normal_close_unconfirmed");
    flags.resumeLineAfterExit=/resume/i.test(session.text(closeAt))&&/agy\s+--conversation\b/.test(session.text(closeAt));need(flags.resumeLineAfterExit,"resume_line_not_observed");
    await session.wait(()=>(!existsSync(managed)||readdirSync(managed).length===0)&&daemon.bus.stateOf("agy")==="offline",session.deadline-performance.now(),true);flags.managedFilesRemoved=true;
    await session.stop();cleanup.interactiveJoined=session.cleanupConfirmed;
    need(bystander[0]===sha(readFileSync(join(other,"plugin.json")))&&bystander[1]===sha(readFileSync(join(rules,"r.md"))),"bystanders_changed");flags.bystandersUnchanged=true;
    client=await ControlClient.connect(stateDir,{role:"console",projectId,projectRoot:project,instanceId});
    const slot=await client.request({t:"native_hook_launch",op:"begin",peer:"agy"});need(slot.ok&&typeof slot.launchId==="string","slot_not_released");
    const ended=await client.request({t:"native_hook_launch",op:"end",peer:"agy",launchId:slot.launchId});need(ended.ok,"fixture_slot_end_unconfirmed");flags.slotReleasedControlOnly=true;
    need(externalFetchAttempts===0&&unrelatedLoopbackAttempts===0&&providerDenied===0,"unexpected_network_attempt");flags.noExternalAttempts=true;
    counts.providerRequests=requests;counts.mcpCalls=mcpCalls;counts.fixtureReplies=replySent;counts.outputBytes=session.outputBytes;counts.externalFetchAttempts=externalFetchAttempts;counts.unrelatedLoopbackAttempts=unrelatedLoopbackAttempts;
    need(JSON.stringify(originalHashes())===JSON.stringify(binding.originalProducers),"original_producer_changed");flags.originalsUnchanged=true;stage="complete";
  }catch(error){
    failureClass=error instanceof Error&&["Error","TypeError","SyntaxError","AssertionError"].includes(error.name)?error.name:"unknown";failureSha256=sha(error instanceof Error?`${error.name}:${error.message}`:"unknown");
    const known=["setup_barrier_unobserved","setup_prompt_unknown","tui_total_bound","interactive_ended_before_barrier","interactive_cancelled","interactive_stream_failed","bridge_control_invalid","bridge_start_failed","pty_output_bound","nonce_not_observed_after_inbox","canonical_agy_not_bound","native_normal_close_unconfirmed","resume_line_not_observed","slot_not_released","fixture_slot_end_unconfirmed","unexpected_network_attempt","pinned_bun_helper_unavailable","loopback_policy_not_proven","actual_native_version_changed"];
    const code=error instanceof Error&&error.message.startsWith("task801 ")?error.message.slice(8):"";
    failureCode=known.includes(code)?code:"setup_unconfirmed";process.exitCode=1;
  }
  finally{
    counts.providerRequests=requests;counts.mcpCalls=mcpCalls;counts.fixtureReplies=replySent;counts.providerDenied=providerDenied;counts.hostExternalFetchAttempts=externalFetchAttempts;counts.hostUnrelatedLoopbackAttempts=unrelatedLoopbackAttempts;counts.outputBytes=session?.outputBytes??0;
    const terminalText=session?.text()??"";
    // Raw screen text stays in the controller's results directory (outside the repository), never in the receipt.
    try{writeFileSync(join(process.env.TASK801_RESULTS!,"launcher-screen.txt"),terminalText,{mode:0o600});}catch{}
    const onboardingDiagnostics={intro:terminalText.includes("press Enter to continue"),enterToggleHint:/enter\s+Toggle/i.test(terminalText),enterSelectHint:/enter\s+Select/i.test(terminalText),spaceToggleHint:/space.*toggle/i.test(terminalText),oldDimIntro:terminalText.includes("dim: press Enter to continue"),privacyLabel:terminalText.includes("Yes, I agree to help improve Antigravity CLI by allowing"),privacyAsciiChecked:terminalText.includes("[x] Yes, I agree"),privacyAsciiUnchecked:terminalText.includes("[ ] Yes, I agree"),folderTrust:terminalText.includes("Yes, I trust this folder"),keyBanner:terminalText.includes("Gemini API key"),barePrompt:/^\s*>\s*$/m.test(terminalText),themeWord:/theme/i.test(terminalText),loginWord:/sign in|login|authentication/i.test(terminalText),permissionWord:/permission/i.test(terminalText),deniedWord:/denied|not permitted/i.test(terminalText),outputSha256:sha(terminalText)};
    const privacyLine=terminalText.split("\n").filter((line:string)=>line.includes("Yes, I agree to help improve Antigravity CLI by allowing")).at(-1);
    const privacyPrefix=privacyLine?.slice(0,privacyLine.indexOf("Yes, I agree")).trim();
    const privacyGlyphs=typeof privacyPrefix==="string"&&privacyPrefix.length<=20&&/^[ <>\[\]()xX✓✔☑☐□■●○→*+.:-]*$/.test(privacyPrefix)?privacyPrefix:"unavailable";
    observer?.close();client?.close();
    if(session)try{await session.stop();cleanup.interactiveJoined=session.cleanupConfirmed;}catch{cleanup.interactiveJoined=false;process.exitCode=1;}
    if(daemon)try{await daemon.stop();await daemon.stopped;cleanup.daemonStopped=true;}catch{cleanup.daemonStopped=false;process.exitCode=1;}
    try{await provider?.stop(true);cleanup.providerStopped=true;}catch{cleanup.providerStopped=false;process.exitCode=1;}
    if(registry){try{if(projectId&&instanceId){registry.release(projectId,instanceId);cleanup.registryReleased=registry.get(projectId)?.instanceId===null;}registry.close();cleanup.registryClosed=true;}catch{cleanup.registryClosed=false;process.exitCode=1;}}
    // Whole fresh controller home is removed only by its owner after inventory/owned-process checks.
    if(cleanup.daemonStopped&&cleanup.interactiveJoined&&cleanup.providerStopped)globalThis.fetch=originalFetch;
    const allCleanup=cleanup.interactiveJoined===true&&cleanup.daemonStopped===true&&cleanup.registryReleased===true&&cleanup.registryClosed===true&&cleanup.providerStopped===true;
    const host=safeReceipt({});
    const summary={...host,providerDeclarationCounts,providerDeclarationNames,cleanupConfirmed:allCleanup&&host.cleanupConfirmed===true,stage,failureCode,failureClass,failureSha256,onboardingDiagnostics,privacyGlyphs,passed:stage==="complete"&&process.exitCode!==1,flags,counts,cleanup,binding,
      ownedBirths:[...(Array.isArray(host.ownedBirths)?host.ownedBirths:[]),...(session?.births??[])],normalCloseLimitMs:45000,tuiTotalLimitMs:80000,duplicateLaunchAttempted:false,fixtureTrustTemporary:!!fixtureTrustFile};
    console.log(JSON.stringify(summary));
  }
}
if(import.meta.main)await main();
