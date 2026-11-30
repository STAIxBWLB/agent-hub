import { join } from "node:path";
import { readEvents } from "../../hub/events.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { connect, identity, operationalIncomplete, since, stateDir } = context;
    const fail: CommandContext["fail"] = context.fail;
    if(identity.role==="tools") {
      const hub=await connect();
      try {const result=await hub.request({t:"conductor_operational",op:"export",since:since()});if(result.ok!==true)fail(String(result.error??"operational export unavailable"),result.refusalAudited===true,result.authorityRefused);for(const row of result.events??[])console.log(JSON.stringify(row));operationalIncomplete(result,"event");}
      finally {hub.close();}
      return;
    }
    for (const e of readEvents(join(stateDir, "events.jsonl"), since())) console.log(JSON.stringify(e));
  }
