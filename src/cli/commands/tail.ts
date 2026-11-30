import { contextLine } from "../status-lines.ts";
import { renderTailEvent } from "../tail-render.ts";
import type { CommandContext } from "../command-context.ts";

export async function run({ connect }: CommandContext) {
  const hub = await connect();
  hub.onPush = (msg) => {
    if (msg.t === "event") console.log(renderTailEvent(msg.e));
    else if (msg.t === "context") console.log(`  ${msg.peer}: ${contextLine(msg.reading)}`);
    else if (msg.t === "notice") console.log(`  * ${msg.line}`);
    else if (msg.t === "permission") {
      const options = msg.options.map((o: any) => `${o.optionId} (${o.name})`).join(", ");
      console.log(`  ? ${msg.peer} asks permission: ${String(msg.title).replace(/\n/g, "\n      | ")}\n    answer with: ahub permit ${msg.id} <${options}> | deny`);
    }
  };
  hub.onClose = () => process.exit(0);
  hub.send({ t: "tail" });
  await new Promise(() => {});
}
