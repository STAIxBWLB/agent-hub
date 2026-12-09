import { expect, test } from "bun:test";
import { PiPeer } from "../src/adapters/pi.ts";
import { Bus } from "../src/hub/bus.ts";
import { newEnvelope, type Envelope } from "../src/hub/envelope.ts";
import { createPiRouteAdmission, piConcreteRoutes, resolvePiLaunchAlias } from "../src/hub/pi-route-admission.ts";
import { untilExpectDeadline3000Sleep5P1 } from "./helpers/until.ts";

const models = ["hub/auto", "dgx/coding", "mlx/fast"];
const defaults = { backend: "auto", mlxEnabled: true, models } as const;

for (const { label, secondBackend, override, expected } of [
  { label: "different aliases go out as separate turns", secondBackend: "mlx", override: undefined, expected: [{ alias: "dgx/coding", tasks: ["1"] }, { alias: "mlx/fast", tasks: ["2"] }] },
  { label: "matching aliases share one turn", secondBackend: "dgx", override: undefined, expected: [{ alias: "dgx/coding", tasks: ["1", "2"] }] },
  { label: "a runtime override takes precedence over both class aliases", secondBackend: "mlx", override: "mlx/fast", expected: [{ alias: "mlx/fast", tasks: ["1", "2"] }] },
] as const) {
  test(label, async () => {
    const aliasFor = (task: string) => resolvePiLaunchAlias({
      ...defaults, model: override, taskClass: "implement", classBackend: task === "1" ? "dgx" : secondBackend,
    });
    const ready = new Set<string>();
    const gate = createPiRouteAdmission({ now: () => 0, successMs: 60, retryMs: 10, onSettled: key => ready.add(key) });
    const routesFor = (task: string) => piConcreteRoutes(aliasFor(task), models).map(key => ({ key, probe: async () => "ok" as const }));
    const dispatched: { alias: string; tasks: string[] }[] = [];
    class RecordingPi extends PiPeer {
      async start() { this.setState("idle"); }
      async stop() { this.setState("offline"); }
      async deliver(envs: Envelope[]) {
        const taskIds = envs.flatMap(env => env.refs?.task ? [env.refs.task] : []);
        const first = taskIds[0];
        if (!first) throw new Error("test task reference missing");
        dispatched.push({ alias: aliasFor(first), tasks: taskIds });
      }
    }
    const bus = new Bus({ batchMs: 0 });
    const peer = new RecordingPi("pi", {
      cwd: ".", stateDir: ".", mode: "headless", backend: "auto",
      relay: { url: "http://127.0.0.1", token: "", models: [] },
      executeTool: async () => "", tools: [],
      batchKey: env => env.refs?.task ? aliasFor(env.refs.task) : undefined,
    });
    bus.add(peer);
    try {
      const first = routesFor("1"), second = routesFor("2");
      expect(gate.ready(first)).toBe(false);
      expect(gate.ready(second)).toBe(false);
      await untilExpectDeadline3000Sleep5P1(() => [...first, ...second].every(route => ready.has(route.key)));
      expect(gate.ready(first)).toBe(true);
      expect(gate.ready(second)).toBe(true);
      for (const task of ["1", "2"]) {
        expect(bus.publish(newEnvelope("hub", "work", { kind: "task", to: [peer.id], refs: { task } }))).toEqual([peer.id]);
      }
      await peer.start();
      await untilExpectDeadline3000Sleep5P1(() => dispatched.flatMap(turn => turn.tasks).length === 2);
      expect<readonly { alias: string; tasks: readonly string[] }[]>(dispatched).toEqual(expected);
      expect(dispatched.every(turn => ready.has(turn.alias))).toBe(true);
    } finally {
      await peer.stop();
      bus.closeJournal();
    }
  });
}
