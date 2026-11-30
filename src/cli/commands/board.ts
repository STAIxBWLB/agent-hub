import { supportsBoardReleaseFilter, supportsBoardColumnMetadata, readAllTasks } from "../board-read.ts";
import { renderHandoffs } from "../handoff-output.ts";
import { renderBoard, renderBoardColumns, boardColumnModel } from "../output.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
  const { args, connect, identity, outputOptions, printOutput, showToolText, takeFlags, taskOp, warn } = context;
  const fail: CommandContext["fail"] = context.fail;
  if (args[0] === "import") {
    if (args[1] !== "github" || (args.length - 2) % 2 !== 0) fail("usage: ahub board import github --label <label> [--milestone <milestone>] [--repo <owner/repo>]");
    const selection: Record<string, string> = {};
    for (let i = 2; i < args.length; i += 2) { const key = args[i]!, value = args[i+1]; if (!["--repo", "--label", "--milestone"].includes(key) || !value || Object.hasOwn(selection, key.slice(2))) fail("invalid GitHub import options"); selection[key.slice(2)] = value; }
    if (!selection.label) fail("GitHub import requires --label");
    return console.log(await taskOp("github_import", selection));
  }
  if (args[0] === "--handoffs" || args.includes("--handoffs")) {
    // #604: what this project handed to other projects and the last state each reported (read-only).
    const options = outputOptions();
    return showToolText((data, _c, now, ascii) => renderHandoffs(data, options.columns, now, ascii), await taskOp("hub_task_handoffs", {}), options);
  }
  const options = outputOptions();
  const { one, rest } = takeFlags(args, ["--release", "--release-id"], []);
  if (one["--release"] !== undefined && !one["--release"].trim() || one["--release"] !== undefined && one["--release-id"] !== undefined || one["--release-id"] !== undefined && !/^[1-9]\d*$/.test(one["--release-id"])) fail("choose --release <nonempty name> or --release-id <positive id>");
  const release = one["--release-id"] ? "#"+one["--release-id"] : one["--release"];
  const boardHub = await connect();
  try {
  let boardStatus: any;
  if (release) { const reply = await boardHub.request({ t: "status" }); boardStatus = reply.status; if (!supportsBoardReleaseFilter(boardStatus)) fail("running hub does not support release filters; use a compatible daemon"); }
  const ready = rest.includes("--ready"), byColumn = rest.includes("--columns");
  const state = rest.find((a) => !a.startsWith("--"));
  if (byColumn && !boardStatus) boardStatus = (await boardHub.request({ t: "status" })).status;
  if (byColumn && !supportsBoardColumnMetadata(boardStatus)) fail("running hub does not support accurate board column metadata; use a compatible daemon");
  const tasks = await readAllTasks(args => taskOp("hub_task_list", args, false, boardHub), { ...(ready ? { ready: true } : state ? { state } : {}), ...(release ? { release } : {}), ...(byColumn ? { columnMetadata: true } : {}) }, identity.role === "tools");
  if (options.json && !byColumn) return console.log(JSON.stringify(tasks, null, 2));
  let allTasks: any[] | null = tasks;
  if (ready || state || release) {
    try { allTasks = await readAllTasks(args => taskOp("hub_task_list", args, true, boardHub), byColumn ? { columnMetadata: true } : {}, identity.role === "tools"); }
    catch (error) {
      if (byColumn) fail("board column dependency context unavailable; retry with a complete snapshot");
      allTasks = null;
      warn(`dependency stages unavailable; showing filtered rows without stages: ${String((error as Error).message).replace(/[\n\t]/g, " ")}`);
    }
  }
  if (byColumn) {
    const status = (await boardHub.request({ t: "status" })).status; if (!status?.peers) fail("peer status unavailable"); if (options.json) console.log(JSON.stringify({ tasks, ...boardColumnModel(tasks, status.peers, allTasks) }, null, 2)); else printOutput(renderBoardColumns(tasks, status.peers, options.columns, Date.now(), options.full, allTasks), options.color);
  } else printOutput(renderBoard(tasks, options.columns, Date.now(), options.full, allTasks), options.color);
  } finally { boardHub.close(); }
}
