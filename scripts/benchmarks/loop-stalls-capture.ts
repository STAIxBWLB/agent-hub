import { readFileSync } from "node:fs";
import type { PeerAdapter } from "../../src/hub/peers.ts";

export const captureLabels = ["2000", "no-marker", "one", "500", "1000", "oversize"] as const;
type Shape = typeof captureLabels[number];

export function captureAnswer(shape: Shape): string {
  const marker = "amem: decision | - | synthetic public decision";
  const body = shape === "oversize" ? 300_000 : 100_000;
  const lines = shape === "one" ? 1 : shape === "500" ? 500 : shape === "1000" ? 1000 : 2000;
  return ("x".repeat(body / lines - 1) + "\n").repeat(lines) + (shape === "no-marker" ? "m".repeat(marker.length) : marker);
}

// Loaded only by an isolated synthetic child. Time the actual closure without adding
// a public daemon port or weakening the policy checks. Refuse drift in its call sites.
export function captureProbe(shape: Shape, counted: boolean) {
  const totals: Record<string, number> = {};
  const answer = captureAnswer(shape);
  let measuring = false, inProject = false, inKey = false;
  const probe = {
    bind: undefined as undefined | ((owner: PeerAdapter, cwd: string, session: () => string) => void),
    time<T>(name: string, fn: () => T): T {
      if (!measuring || (!inProject && (name === "memoryProjectKey" || name === "resolveAlias"))) return fn();
      if (name === "memoryProjectFor") inProject = true;
      if (name === "memoryProjectKey") inKey = true;
      const start = performance.now();
      try { return fn(); }
      finally {
        totals[name] = (totals[name] ?? 0) + performance.now() - start;
        if (name === "memoryProjectFor") inProject = false;
        if (name === "memoryProjectKey") inKey = false;
        totals[name + "Calls"] = (totals[name + "Calls"] ?? 0) + 1;
      }
    },
  };
  Object.assign(globalThis, { loopStallProbe: probe });
  Bun.plugin({ name: "synthetic-capture", setup(build) {
    if (counted) build.onLoad({ filter: /\/hub\/memory-profile\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const original = "return resolveAlias(homeFor(opts), memoryProjectKey(cwd));";
      if (source.split(original).length !== 2) throw new Error("project lookup changed");
      const contents = source.replace(original, `
        const probe = globalThis.loopStallProbe;
        const home = homeFor(opts);
        const key = probe.time("memoryProjectKey", () => memoryProjectKey(cwd));
        return probe.time("resolveAlias", () => resolveAlias(home, key));`);
      return { loader: "ts", contents };
    });
    build.onLoad({ filter: /\/hub\/daemon\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      const start = source.indexOf("function bindRecordOwner("), end = source.indexOf("function recordReadCwd(", start);
      if (start < 0 || end < 0) throw new Error("missing record owner");
      let scoped = source.slice(start, end);
      if (counted) {
        const from = scoped.indexOf("const current = () => {");
        if (from < 0) throw new Error("missing policy fence");
        let fence = scoped.slice(from).replace("const current = () => {", 'const current = () => globalThis.loopStallProbe.time("current", () => {')
          .replace("};\n      const policy: RecordCapturePolicy", "});\n      const policy: RecordCapturePolicy");
        for (const call of ["recordPolicy(cwd)", "memorySyncPolicyVersion()", "binding.assertCurrent()", "memoryProjectFor(opts.cwd)"]) {
          if (fence.split(call).length !== 2) throw new Error("capture fence changed");
          fence = fence.replace(call, `globalThis.loopStallProbe.time("${call.split("(")[0]}", () => ${call})`);
        }
        scoped = scoped.slice(0, from) + fence;
      }
      return { loader: "ts", contents: source.slice(0, start) + "globalThis.loopStallProbe.bind = bindRecordOwner;\n" + scoped + source.slice(end) };
    });
  } });
  return { answer, totals, bind(owner: PeerAdapter, cwd: string) {
    if (!probe.bind) throw new Error("record capture hook not loaded");
    probe.bind(owner, cwd, () => "synthetic-session");
  }, finish(fn: () => unknown) {
    const cp = require("node:child_process") as typeof import("node:child_process");
    const spawn = cp.spawnSync;
    if (counted) cp.spawnSync = new Proxy(spawn, { apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      if (inKey && /(^|[/])git$/.test(args[0]) && result.pid > 0) totals.gitChildren = (totals.gitChildren ?? 0) + 1;
      return result;
    } });
    measuring = true;
    try { probe.time("finalAnswer", fn); } finally { measuring = false; if (counted) cp.spawnSync = spawn; }
  } };
}
