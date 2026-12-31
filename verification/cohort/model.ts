import { enabled, initial, next, type Event, type State } from "./oracle.ts";

interface Node {
  state: State;
  trace: Event[];
}

interface Options {
  maxExpanded?: number;
  interrupted?: () => boolean;
}

// Keep the shortest trace to each distinct state. Count the initial state
// once and every enabled transition, including edges to already seen states.
export function explore(options: Options = {}) {
  const queue: Node[] = [{ state: initial, trace: [] }];
  const seen = new Set([JSON.stringify(initial)]);
  let generated = 1;
  let head = 0;
  while (head < queue.length) {
    if (head >= (options.maxExpanded ?? Infinity) || options.interrupted?.()) break;
    const { state, trace } = queue[head++]!;
    for (const event of enabled(state)) {
      const successor = next(state, event);
      generated++;
      const key = JSON.stringify(successor);
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ state: successor, trace: [...trace, event] });
    }
  }
  const queued = queue.length - head;
  const waiting = queue.filter(node => node.state.phase === "waiting");
  const status = queued ? "incomplete" : "complete";
  return { status, distinct: seen.size, generated, queued, waiting } as const;
}

export function vectors(run: ReturnType<typeof explore>): string {
  if (run.status !== "complete") throw new Error("incomplete exploration");
  return run.waiting.map(({ state, trace }) => {
    const result = next(state, "confirm");
    return [trace.join(" ") || "start", "->", result.phase, result.targetGeneration, result.targetTree, result.requests].join(" ");
  }).join("\n") + "\n";
}

if (import.meta.main) {
  const run = explore();
  const { waiting, ...counts } = run;
  console.error({ ...counts, waiting: waiting.length });
  console.write(vectors(run));
}
