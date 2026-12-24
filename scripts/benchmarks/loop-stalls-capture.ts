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
  let measuring = false;
  const probe = {
    bind: undefined as undefined | ((owner: PeerAdapter, cwd: string, session: () => string) => void),
    time<T>(name: string, fn: () => T): T {
      if (!measuring) return fn();
      const start = performance.now();
      try { return fn(); }
      finally {
        totals[name] = (totals[name] ?? 0) + performance.now() - start;
        totals[name + "Calls"] = (totals[name + "Calls"] ?? 0) + 1;
      }
    },
  };
  Object.assign(globalThis, { loopStallProbe: probe });
  Bun.plugin({ name: "synthetic-capture", setup(build) {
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
    measuring = true;
    try { probe.time("finalAnswer", fn); } finally { measuring = false; }
  } };
}
