import { join } from "node:path";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, exec, identity, operationalIncomplete, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if (identity.role !== "tools") return exec("tail", [args.includes("-f") ? "-f" : "-n100", join(stateDir, "hub.log")]);
    const hub=await connect();const pending:string[]=[];let ready=false,incompleteShown=false;
    hub.onPush=message=>{if(message.t==="operational_log" && typeof message.line==="string"){if(message.complete===false && !incompleteShown){operationalIncomplete(message,"log");incompleteShown=true;}if(ready)console.log(message.line);else if(pending.length<100)pending.push(message.line);}};
    try {
      const result=await hub.request({t:"conductor_operational",op:"logs",follow:args.includes("-f")});
      if(result.ok!==true)fail(String(result.error??"operational logs unavailable"),result.refusalAudited===true,result.authorityRefused);
      for(const line of result.lines??[])console.log(line);
      ready=true;for(const line of pending)console.log(line);
      if(!incompleteShown){operationalIncomplete(result,"log");if(result.complete===false)incompleteShown=true;}
      if(args.includes("-f"))await new Promise<void>(resolve=>{
        const finish=()=>{process.off("SIGINT",finish);resolve();};
        hub.onClose=finish;process.once("SIGINT",finish);
      });
    } finally {hub.close();}
  }
