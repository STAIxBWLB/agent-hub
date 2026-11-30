import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect } = context;
    const fail: CommandContext["fail"] = context.fail;
    const [id, option] = args;
    if (!id || !option) fail("usage: ahub permit <id> <option|deny>");
    const hub = await connect();
    hub.send({ t: "permit", id, ...(option === "deny" ? {} : { option }) });
    await hub.request({ t: "status" }); // flush before closing
    hub.close();
  }
