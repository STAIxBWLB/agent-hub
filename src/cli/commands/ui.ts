import { spawnSync } from "node:child_process";
import { openManager, stopManager } from "../../hub/manager.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, delegatedPeer, setJsonBlockers, warn } = context;
    const fail: CommandContext["fail"] = context.fail;
    const display = { json: args.includes("--json") };
    setJsonBlockers(display.json);
    const all = args.includes("--all");
    const stop = args.includes("--stop"), noOpen = args.includes("--no-open");
    const invalid = args.some(arg => !["--no-open", "--all", "--stop", "--settings", "--json"].includes(arg));
    if (display.json && (invalid || (stop ? !all || noOpen : !noOpen)))
      fail("usage: ahub ui [--settings] [--no-open [--json]] | --all [--no-open [--json]] | --all --stop [--json]");
    if (invalid) fail("usage: ahub ui [--settings] [--no-open] | --all [--no-open] | --all --stop");
    // #269: a settings session belongs to one project's hub; the unified dashboard stays an ordinary session.
    const settings = args.includes("--settings");
    if (settings && all) fail("ahub ui --settings opens one project's dashboard; run it without --all");
    if (stop) {
      if (!all || noOpen) fail("usage: ahub ui --all --stop");
      await stopManager();
      if (display.json) return console.log(JSON.stringify({ ok: true, stopped: true }));
      return console.log("dashboard manager stopped; project hubs were kept running");
    }
    let url: string;
    if (all) url = await openManager({ liveTest: !!delegatedPeer });
    else {
      const hub = await connect();
      try {
        const res = await hub.request({ t: "ui", ...(settings ? { settings: true } : {}), ...(delegatedPeer ? { liveTest: true } : {}) }, 10_000);
        if (!res.ok) fail(res.error);
        if (delegatedPeer && res.liveTest !== true) fail("this hub cannot restrict delegated dashboard content; use a live-test-capable hub");
        // A hub older than #269 ignores the field and would hand out an ordinary session without saying so.
        if (settings && res.settings !== true) fail("this hub does not open settings sessions; upgrade the running hub to use ahub ui --settings");
        url = res.url;
      } finally { hub.close(); }
    }
    if (settings) warn("Settings session: for 15 minutes this dashboard session may change permission modes, routing and start settings");
    if (display.json) return console.log(JSON.stringify({
      ok: true, url, origin: new URL(url).origin, mode: all ? "manager" : "hub", settings,
    }));
    if (args.includes("--no-open")) return console.log(url);
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const opened = spawnSync(opener, [url], { stdio: "ignore", timeout: 10_000 });
    if (opened.error || opened.status !== 0) console.log(`Open this one-time link within 60 seconds:\n${url}`);
    else console.log("Dashboard opened. The session expires in one hour; run ahub ui to reopen it.");
  }
