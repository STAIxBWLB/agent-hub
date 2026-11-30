import { LIVE_TEST_PERSON_REFUSAL } from "../identity.ts";
import { asciiMarkers } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, liveTest, outputOptions } = context;
  const fail: CommandContext["fail"] = context.fail;
  if (liveTest && !["list", "status"].includes(args[0] ?? "")) fail(LIVE_TEST_PERSON_REFUSAL);
  const { runRoomCommand, roomCommandError } = await import("../room.ts");
  const hub = await connect();
  try { const look = outputOptions([]); await runRoomCommand(args, message => hub.request(message), undefined, { columns: look.columns, color: look.color, ascii: asciiMarkers(process.env, false) }); }
  catch (error) { fail(roomCommandError(error)); }
  finally { hub.close(); }
}
