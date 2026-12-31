// Two distinct owners, both intents recorded. Only the integrating task can
// change hands, so its generation also identifies the cohort revision here.
export const cap = 3;
export type Event = "stop" | "edit" | "handoff" | "toggleFacts" | "confirm";
export interface State {
  generation: 0 | 1;
  tree: 0 | 1;
  targetGeneration: 0 | 1;
  targetTree: 0 | 1;
  requests: number;
  stopped: boolean;
  factsCurrent: boolean;
  phase: "waiting" | "integrated" | "unresolved";
}

export const initial: State = {
  generation: 0, tree: 0, targetGeneration: 0, targetTree: 0, requests: 1,
  stopped: false, factsCurrent: true, phase: "waiting",
};

export function enabled(s: State): Event[] {
  if (s.phase !== "waiting") return [];
  const events: Event[] = [];
  if (!s.stopped) events.push("stop");
  if (!s.tree) events.push("edit");
  if (!s.generation) events.push("handoff");
  events.push("toggleFacts", "confirm");
  return events;
}

// Contract from #2506. A request belongs to its generation. An invalidated
// request consumes no budget in the new generation.
export function next(s: State, event: Event): State {
  switch (event) {
    case "stop": return { ...s, stopped: true };
    case "edit": return { ...s, tree: 1 };
    case "handoff": return { ...s, generation: 1 };
    case "toggleFacts": return { ...s, factsCurrent: !s.factsCurrent };
    case "confirm": {
      const used = s.generation === s.targetGeneration ? s.requests : 0;
      if (used && s.stopped && s.factsCurrent && s.tree === s.targetTree) return { ...s, phase: "integrated" };
      if (used === cap) return { ...s, phase: "unresolved" };
      return { ...s, requests: used + 1, targetGeneration: s.generation, targetTree: s.tree };
    }
  }
}
