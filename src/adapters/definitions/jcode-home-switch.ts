import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { jcodeVersionAsync, type JcodePeer } from "../jcode.ts";
import { jcodeMcpReady } from "./native-cli-jcode-mcp.ts";
import { hubJcodeHomePath, jcodeOwnHome, sameJcodeHome } from "./native-cli-jcode-home.ts";
import { jcodeHomeApplicable, planJcodeHomeInit } from "./native-cli-jcode-home-init.ts";
import { type HomeReason, checkJcodeLogin, pendingJcodeHome, provisionJcodeHome, settleJcodeHome, stageJcodeHome } from "./jcode-provision.ts";
import type { Bus } from "../../hub/bus.ts";
import type { HubConfig } from "../../hub/config.ts";
import { hubHome, projectRoot } from "../../hub/project.ts";
import { idFor } from "../../hub/project-id.ts";

type Start = () => Promise<Record<string, unknown>>;
type LaunchOptions = { model?: string; providerProfile?: string };
// Only selections cross homes. A native session id belongs to the home that created it.
function selections(owner: JcodePeer): LaunchOptions {
  const { model, providerProfile } = owner.recoveryMetadata().launch as LaunchOptions;
  return { model, providerProfile };
}
interface SwitchHost {
  cwd: string;
  stateDir: string;
  bundle: string;
  config: HubConfig;
  bus: Bus;
  launches: Map<string, JcodePeer>;
  stops: Set<string>;
  unavailable(peer: string, setupOnly?: boolean): boolean;
  changing(peer: string): boolean;
  stopping(): boolean;
  launch(peer: string, options: LaunchOptions): ReturnType<Start>;
  publishHome(effective: string, local: string | undefined): void;
  updated(): void;
}

const peer = "jcode";
export function createJcodeHomeSwitch(host: SwitchHost) {
  const { config, bus, stops, launches, cwd } = host;
  const own = jcodeOwnHome(), home = hubJcodeHomePath(hubHome(), idFor(projectRoot(cwd)));
  let reason: HomeReason | undefined, pending = false, running: Promise<void> | undefined;
  let ordinaryFailure = false;
  let waiting: { owner: JcodePeer; rollback: boolean; options: LaunchOptions } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function report(value?: HomeReason) {
    if (reason === value) return;
    reason = value;
    host.updated();
  }
  const release = () => {
    stops.delete(peer);
    if (!host.stopping()) void bus.drain(peer);
  };
  const schedule = () => {
    if (!timer && !host.stopping()) {
      timer = setTimeout(() => { timer = undefined; void advance(); }, 1000);
      timer.unref();
    }
  };
  // The owner may have exited after stop's deadline. Only a successful group stop proves the slot is free.
  function retain(owner: JcodePeer, options = selections(owner)) {
    stops.add(peer);
    waiting = { owner, rollback: pending, options };
    // A failed first launch never reached normal registration. Keep the fenced recipient known
    // so the bus journals addressed deliveries and daemon shutdown still owns the process.
    if (bus.peers.get(peer) !== owner) bus.add(owner);
    report("waiting for exit");
    schedule();
  }
  function restore(failure?: HomeReason) {
    pending = false;
    try { host.publishHome(own, settleJcodeHome(cwd, home, own, false)); }
    catch {
      // A failed compare-and-write must not replace a person's edit or prevent recovery.
      host.publishHome(own, own);
      failure = "local config changed";
    }
    report(failure);
  }
  function cancelOptOut() {
    if (!pending || waiting || config.jcode_home_auto !== false) return false;
    restore();
    return true;
  }
  async function firstStart(launch: Start, options: LaunchOptions) {
    // An offline init can predate roster admission. The first owned launch is the
    // last point at which to pick up its marker, even if startup skipped setup.
    if (!pending && sameJcodeHome(config.jcode_home, home)) pending = pendingJcodeHome(home);
    cancelOptOut();
    if (!pending || host.unavailable(peer)) {
      const result = await launch();
      if (result.ok && ordinaryFailure) { ordinaryFailure = false; if (reason === "start failed") report(); }
      return result;
    }
    const held = stops.has(peer);
    stops.add(peer);
    try {
      // Even an in-process setup can predate the actual launch options.
      const readiness = await checkJcodeLogin(config, home, cwd, options);
      if (host.unavailable(peer)) return { ok: false, error: "Jcode lifecycle changed during login check" };
      if (!pending || cancelOptOut()) return await launch();
      if (readiness !== "ready") {
        restore(readiness);
        return await launch();
      }
      let result;
      try { result = await launch(); }
      catch (error) {
        if (waiting) throw error; // startOwnedAcp already withheld native details and named the exit hold
        result = { ok: false, error: "Jcode start failed" };
      }
      if (result.ok) {
        pending = false;
        report();
        settleJcodeHome(cwd, home, own, true);
        return result;
      }
      if (waiting || host.unavailable(peer)) return result;
      restore("start failed");
      return await launch();
    } finally { if (!held && !waiting) release(); }
  }
  async function advance() {
    if (host.stopping()) return;
    if (waiting) {
      const held = waiting;
      try { await held.owner.stop(); }
      catch { schedule(); return; }
      if (launches.get(peer) !== held.owner) return;
      launches.delete(peer);
      waiting = undefined;
      try {
        if (held.rollback && !host.unavailable(peer)) {
          restore("start failed");
          await host.launch(peer, held.options);
        } else { ordinaryFailure = !held.rollback; report("start failed"); }
      } catch { if (!waiting) report("start failed"); }
      finally { if (!waiting) release(); }
      return;
    }
    if (!pending || cancelOptOut()) return;
    const owner = launches.get(peer);
    if (!owner || owner.state === "offline") {
      // An in-progress launch may still be probing with the previous home pinned.
      if (host.changing(peer)) { report("waiting for idle"); schedule(); }
      else if (owner || reason === "waiting for idle") report("next launch");
      return;
    }
    const idle = () => {
      if (!pending || waiting || host.stopping() || cancelOptOut()) return false;
      if (owner.nativeFrontendAttached) { report("terminal attached"); return false; }
      if (owner.waitingForTui || host.unavailable(peer) || host.changing(peer) || stops.has(peer) || launches.get(peer) !== owner
        || bus.peers.get(peer) !== owner || bus.stateOf(peer) !== "idle" || bus.hasInFlight(peer)) {
        report("waiting for idle"); schedule(); return false;
      }
      return true;
    };
    if (!idle()) return;
    // A busy turn may have outlived the login or the installed executable.
    // Both homes need the same command and project entry, including rollback.
    const options = selections(owner);
    const command = [...config.jcode_cmd];
    const commandChanged = () => command.length !== config.jcode_cmd.length || command.some((arg, i) => arg !== config.jcode_cmd[i]);
    let failure: HomeReason | undefined;
    try {
      const version = await jcodeVersionAsync(command, cwd);
      if (commandChanged()) failure = "command changed";
      else if (!version.ok) failure = "version refused";
      else {
        const login = await checkJcodeLogin(config, home, cwd, options);
        if (login !== "ready") failure = login;
      }
    } catch { failure = "check failed"; }
    if (!idle()) return;
    if (commandChanged()) failure = "command changed";
    if (!failure && (!existsSync(join(home, "mcp.json")) || !existsSync(join(own, "mcp.json")))) failure = "MCP drift";
    if (!failure) {
      try { if (!jcodeMcpReady(cwd, host.stateDir, host.bundle)) failure = "project MCP stale"; }
      catch { failure = "project MCP stale"; }
    }
    if (failure) {
      try { restore(failure); } catch { report("setup failed"); }
      return;
    }
    // Synchronous with the final idle check. This also excludes native TUI requests until handoff.
    stops.add(peer);
    try {
      try { await owner.stop("switch Jcode home"); }
      catch { retain(owner, options); return; }
      if (!host.unavailable(peer)) await host.launch(peer, options);
    } catch { if (!waiting) report("start failed"); }
    finally { if (!waiting) release(); }
  }
  async function prepare(installed: boolean) {
    if (host.unavailable(peer, installed) || waiting || cancelOptOut() || pending) return;
    if (sameJcodeHome(config.jcode_home, home)) {
      pending = pendingJcodeHome(home);
      cancelOptOut();
      return;
    }
    if (!jcodeHomeApplicable(config, process.env, installed)) return;
    const plan = planJcodeHomeInit({ cwd, stateDir: host.stateDir, bundle: host.bundle, hubHome: hubHome(), config, env: process.env, installed }).plan;
    if (!plan || plan.home !== home) return;
    const owner = launches.get(peer);
    const result = await provisionJcodeHome(plan, config, join(dirname(host.bundle), "skills"), cwd, owner ? selections(owner) : {});
    if (host.unavailable(peer, installed) || !jcodeHomeApplicable(config, process.env, installed)) return;
    if (result !== "ready") { report(result); return; }
    stageJcodeHome(cwd, plan);
    host.publishHome(home, home);
    pending = true;
    report();
    if (!host.unavailable(peer)) await advance();
  }
  function init(installed = false) {
    running ??= prepare(installed).catch(() => report("setup failed")).finally(() => { running = undefined; });
    return running;
  }
  return { init, firstStart, retain, onReload() { if (!stops.has(peer)) cancelOptOut(); }, get reason() {
    return reason === "terminal attached" && launches.get(peer)?.state === "offline" ? "next launch" : reason;
  } };
}
