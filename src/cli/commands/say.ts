import { sayRecipients } from "../say-input.ts";
import { freeText } from "../free-text.ts";
import { paint } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect } = context;
  const fail: CommandContext["fail"] = context.fail;
  let addressed: ReturnType<typeof sayRecipients>;
  try { addressed = sayRecipients(args); } catch (error) { return fail((error as Error).message); }
  const { to, text } = addressed;
  const body = text.length ? freeText(text, "ahub say [@peer ...] <text>") : "";
  const hub = await connect();
  const res = await hub.request({ t: "send", body, to });
  hub.close();
  if (!res.ok) fail(res.error);
  if (res.recorded) return console.log("recorded only ([FYI]); no peer was interrupted");
  if (res.dropped === "hop") return console.log(res.notice);
  console.log(paint([{ text: res.targets.length ? `queued for: ${res.targets.join(", ")}` : "no peers attached; nothing delivered" }], false));
  if (typeof res.notice === "string" && res.notice) console.log(paint([{ text: res.notice }], false));
}
