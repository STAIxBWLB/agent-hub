import { hubGitSync, hubGitEnv } from "../../hub/git.ts";
import { confirmTidy, planTidy, realTidyGit, rowsFromReply, type TidyGit } from "../worktree-tidy.ts";
import { renderTidyPreview, renderTidyResult, renderWorktrees } from "../worktrees-output.ts";
import { asciiMarkers } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { connect, cwd, outputArguments, outputOptions, printOutput } = context;
    const fail: CommandContext["fail"] = context.fail;
    const options = outputOptions();
    const rest = outputArguments();
    const sub = rest[0] === "tidy" ? "tidy" : undefined;
    const flags = sub ? rest.slice(1) : rest;
    const at = flags.indexOf("--confirm");
    const fingerprint = at >= 0 ? flags[at + 1] : undefined;
    const known = flags.every((arg, i) => arg === "--confirm" || i === at + 1 && at >= 0);
    if ((rest.length && !sub && rest.some(arg => !arg.startsWith("--"))) || !known || (at >= 0 && (!sub || fingerprint === undefined || fingerprint.startsWith("--"))) || (sub === undefined && at >= 0)) fail("usage: ahub worktrees [--json] | tidy [--json] | tidy --confirm <fingerprint>");
    const hub = await connect();
    const reply = await hub.request({ t: "worktrees" }, 20_000);
    hub.close();
    if (!reply.ok) return fail(String(reply.error ?? "the worktree shelf is unavailable"));
    if (!sub) return options.json ? console.log(JSON.stringify({ live: reply.live, settled: reply.settled, complete: reply.complete }, null, 2)) : printOutput(renderWorktrees(reply, options.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), options.color);
    // tidy: read-only git in this process to decide what is safe; the daemon only said which rows are settled.
    const git: TidyGit = realTidyGit((argv, dir) => { const run = hubGitSync(argv, { cwd: dir, encoding: "utf8", timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: hubGitEnv(process.env, { repositoryIsolation: true }) }); return run.error ? undefined : { status: run.status, stdout: String(run.stdout ?? "") }; });
    const plan = planTidy(rowsFromReply(reply.settled ?? [], cwd, git), cwd, git);
    if (at < 0) return options.json ? console.log(JSON.stringify({ entries: plan.entries, removable: plan.removable, fingerprint: plan.fingerprint }, null, 2)) : printOutput(renderTidyPreview(plan, options.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), options.color);
    const result = confirmTidy(plan, fingerprint!, cwd, git);
    if (!result.ok) return fail(result.error);
    if (options.json) return console.log(JSON.stringify({ outcomes: result.outcomes }, null, 2));
    printOutput(renderTidyResult(result.outcomes, options.columns, Date.now(), asciiMarkers(process.env, process.argv.includes("--ascii"))), options.color);
  }
