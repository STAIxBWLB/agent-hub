#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { constants } from "node:os";
import { ownedProcesses, parseProcessSnapshot, processIdentity, scopedProcessSnapshot } from "./process-ownership.mjs";

const [root, ledger, summary, command, ...args] = process.argv.slice(2);
if (!root || !ledger || !summary || !command) {
  console.error("usage: node scripts/check-shard-runner.mjs <suite-root> <ledger> <summary> <runner> [args...]");
  process.exit(2);
}

// A separate group keeps terminal signals at the supervisor. Bun's --no-orphans
// is unsuitable here: it propagates to nested Bun CLIs and stops their daemons
// when those CLIs exit normally.
const runner = spawn(command, args, { detached: true, stdio: "inherit" });
const exited = new Promise(resolve => {
  runner.once("error", error => {
    console.error(`check: cannot start shard runner: ${error.code ?? "unknown error"}`);
    resolve(2);
  });
  runner.once("exit", (code, signal) => resolve(code ?? 128 + (constants.signals[signal] ?? 0)));
});
let stopping;
const readSnapshot = ps => parseProcessSnapshot(execFileSync(ps, ["-axo", "pid=,ppid=,pgid=,lstart=,args="], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 1000, killSignal: "SIGKILL",
}));

function snapshot() {
  try { return readSnapshot("ps"); }
  catch { return readSnapshot("/bin/ps"); }
}

async function stop(signal, exitStatus = 128 + constants.signals[signal]) {
  const known = new Map();
  const pid = String(runner.pid);
  let births = [];
  try { births = readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => typeof row?.root === "string"); }
  catch { console.error("check: shard cancellation could not read its ownership ledger"); }
  let inventoryError;
  let useScopedInventory = false;
  try {
    for (const attempt of [0, 1, 2, 3]) {
      let rows;
      try {
        if (!useScopedInventory) {
          try { rows = snapshot(); }
          catch { useScopedInventory = true; }
        }
        rows ??= scopedProcessSnapshot(pid, births, known.keys(), process.pid);
        inventoryError = undefined;
      } catch (error) {
        // Keep the runner alive for the next pass so its detached children
        // can still be identified through their parent chain.
        inventoryError = error;
        continue;
      }
      const leader = rows.find(row => row.pid === pid);
      const owned = ownedProcesses(rows, root, births);
      const pids = new Set(owned.map(row => row.pid));
      // Spawn created this group. As with the ownership ledger, an existing
      // group without its leader is still ours unless a new leader took the PID.
      if (!leader || (leader.ppid === String(process.pid) && leader.pgid === pid)) {
        for (const row of rows) if (row.pgid === pid) pids.add(row.pid);
      }
      // Retain exact process identities when a signalled parent exits and its
      // detached children are reparented. Start with the live group and ledger.
      for (const row of rows) if (known.get(row.pid) === processIdentity(row)) pids.add(row.pid);
      for (let size = -1; size !== pids.size;) {
        size = pids.size;
        for (const row of rows) if (pids.has(row.ppid)) pids.add(row.pid);
      }
      pids.delete(String(process.pid));
      if (!pids.size) break;
      const termination = attempt === 0 ? signal : "SIGKILL";
      for (const row of rows) {
        if (!pids.has(row.pid)) continue;
        known.set(row.pid, processIdentity(row));
        try { process.kill(Number(row.pid), termination); }
        catch (error) { if (error.code !== "ESRCH") throw error; }
      }
      await delay(100);
    }
  } catch (error) {
    console.error(`check: could not finish shard cancellation: ${error.code ?? "process inventory unavailable"}`);
  } finally {
    if (inventoryError) {
      console.error(`check: shard process inventory unavailable: ${inventoryError.code ?? "unknown error"}`);
    }
    if (runner.exitCode === null && runner.signalCode === null) {
      if (inventoryError && runner.pid) {
        // The live child handle anchors the private group created by spawn.
        // Without a process snapshot there is no witness for other groups.
        try { process.kill(-runner.pid, "SIGKILL"); }
        catch (error) {
          if (error.code !== "ESRCH") console.error(`check: could not stop shard process group: ${error.code}`);
        }
      }
      runner.kill("SIGKILL");
    }
  }
  return exitStatus;
}

async function completionReported() {
  // The filter drains the runner's last output independently. Give it a
  // bounded window even if an inherited FIFO writer never closes.
  try {
    for (let attempt = 0; attempt < 10 && !stopping; attempt++) {
      if (/^R /m.test(readFileSync(summary, "utf8"))) return true;
      await delay(100);
    }
    return /^R /m.test(readFileSync(summary, "utf8"));
  } catch {
    console.error("check: shard completion summary unavailable");
    return false;
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { stopping ??= stop(signal); });
const status = await exited;
if (!stopping && runner.pid) {
  if (status !== 0) stopping = stop("SIGTERM", status);
  else if (!(await completionReported()) && !stopping) {
    let incompleteStatus = status;
    try { appendFileSync(summary, "M\n"); }
    catch {
      console.error("check: could not mark shard completion missing");
      incompleteStatus = 1;
    }
    stopping = stop("SIGTERM", incompleteStatus);
  }
}
process.exitCode = stopping ? await stopping : status;
