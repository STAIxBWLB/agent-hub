import { dirname, join } from "node:path";
import type { JcodePeer } from "../jcode.ts";
import { hubJcodeHomePath, jcodeOwnHome, sameJcodeHome } from "./native-cli-jcode-home.ts";
import { jcodeHomeApplicable, planJcodeHomeInit } from "./native-cli-jcode-home-init.ts";
import { type HomeReason, checkJcodeLogin, pendingJcodeHome, provisionJcodeHome, settleJcodeHome, stageJcodeHome } from "./jcode-provision.ts";
import type { Bus } from "../../hub/bus.ts";
import type { HubConfig } from "../../hub/config.ts";
import { hubHome, projectRoot } from "../../hub/project.ts";
import { idFor } from "../../hub/project-id.ts";

type Start = () => Promise<Record<string, unknown>>;
interface SwitchHost {
  cwd: string;
  stateDir: string;
  bundle: string;
  config: HubConfig;
  bus: Bus;
  launches: Map<string, JcodePeer>;
  stops: Set<string>;
  unavailable(peer: string): boolean;
  changing(peer: string): boolean;
  stopping(): boolean;
  launch(peer: string): ReturnType<Start>;
  updated(): void;
}

const peer = "jcode";
export function createJcodeHomeSwitch(host: SwitchHost) {
  const { config, bus, stops, launches, cwd } = host;
  const own = jcodeOwnHome(), home = hubJcodeHomePath(hubHome(), idFor(projectRoot(cwd)));
  let recheck = false;
  let reason: HomeReason | undefined, pending = false, running: Promise<void> | undefined;
  let waiting: { owner: JcodePeer; rollback: boolean } | undefined;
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
  function retain(owner: JcodePeer) {
    stops.add(peer);
    waiting = { owner, rollback: pending };
    // A failed first launch never reached normal registration. Keep the fenced recipient known
    // so the bus journals addressed deliveries and daemon shutdown still owns the process.
    if (bus.peers.get(peer) !== owner) bus.add(owner);
    report("waiting for exit");
    schedule();
  }
  function restore(failure: HomeReason = "start failed") {
    settleJcodeHome(cwd, home, own, false);
    config.jcode_home = own;
    pending = false;
    report(failure);
  }
  async function firstStart(launch: Start) {
    if (!pending || host.unavailable(peer)) return launch();
    const held = stops.has(peer);
    stops.add(peer);
    try {
      // A marker left by an offline init may be older than the login it verified.
      if (recheck) {
        const readiness = await checkJcodeLogin(config, home);
        if (host.unavailable(peer)) return { ok: false, error: "Jcode lifecycle changed during login check" };
        recheck = false;
        if (readiness !== "ready") {
          restore(readiness);
          return await launch();
        }
      }
      let result;
      try { result = await launch(); }
      catch { result = { ok: false, error: "Jcode start failed" }; }
      if (result.ok) {
        pending = false;
        report();
        settleJcodeHome(cwd, home, own, true);
        return result;
      }
      if (waiting || host.unavailable(peer)) return result;
      restore();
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
          restore();
          await host.launch(peer);
        } else report("start failed");
      } catch { report("start failed"); }
      finally { if (!waiting) release(); }
      return;
    }
    if (!pending) return;
    const owner = launches.get(peer);
    if (owner?.nativeFrontendAttached) { report("terminal attached"); return; }
    if (host.unavailable(peer) || host.changing(peer) || stops.has(peer)) { report("waiting for idle"); schedule(); return; }
    if (!owner || owner.state === "offline") return; // the next ordinary owned start consumes the marker
    if (bus.peers.get(peer) !== owner || bus.stateOf(peer) !== "idle" || bus.hasInFlight(peer)) {
      report("waiting for idle"); schedule(); return;
    }
    // Synchronous with the final idle check. This also excludes native TUI requests until handoff.
    stops.add(peer);
    try {
      try { await owner.stop("switch Jcode home"); }
      catch { retain(owner); return; }
      if (!host.unavailable(peer)) await host.launch(peer);
    } catch { report("start failed"); }
    finally { if (!waiting) release(); }
  }
  async function prepare() {
    if (host.unavailable(peer) || waiting || pending || config.jcode_home_auto === false) return;
    if (sameJcodeHome(config.jcode_home, home)) {
      pending = recheck = pendingJcodeHome(home);
      return;
    }
    if (!jcodeHomeApplicable(config, process.env, false)) return;
    const plan = planJcodeHomeInit({ cwd, stateDir: host.stateDir, bundle: host.bundle, hubHome: hubHome(), config, env: process.env, installed: false }).plan;
    if (!plan || plan.home !== home) return;
    const result = await provisionJcodeHome(plan, config, join(dirname(host.bundle), "skills"));
    if (host.unavailable(peer) || !jcodeHomeApplicable(config, process.env, false)) return;
    if (result !== "ready") { report(result); return; }
    stageJcodeHome(cwd, plan);
    config.jcode_home = home;
    pending = true;
    report();
    await advance();
  }
  function init() {
    running ??= prepare().catch(() => report("setup failed")).finally(() => { running = undefined; });
    return running;
  }
  return { init, firstStart, retain, get reason() { return reason; } };
}
