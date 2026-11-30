import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect } = context;
  const fail: CommandContext["fail"] = context.fail;
  const peer = args[0];
  if (args.length !== 1 || !peer || !/^[a-z][a-z0-9-]{0,31}$/.test(peer)) fail("usage: ahub stop <peer>");
  const hub = await connect();
  try {
    const reply = await hub.request({ t: "peer_stop", peer }, 35_000);
    if (reply.ok !== true) {
      const error = String(reply.error ?? "peer stop request refused");
      fail(/unknown (?:control )?(?:message|request|command)(?:\b|:)|this hub does not know "peer_stop"/i.test(error) ? `${error}; upgrade the running hub to use ahub stop` : error,reply.refusalAudited===true,reply.authorityRefused);
    }
    console.log(`${peer}: ${reply.state}`);
  } finally { hub.close(); }
}
