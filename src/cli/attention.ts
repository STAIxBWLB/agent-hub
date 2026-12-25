import { needs, type Needs, type NeedsInput, type NeedItem } from "../ui/needs.ts";
import { petFrame, type CharacterId, type PetPose } from "../pet/frame.ts";
export function stallAdvice(id: number): string {
  return `configure the peer or ahub task assign ${id} <peer>, or ask the conductor to check task #${id} for cancellation if eligible. Otherwise the person can run ahub task cancel ${id} --reason <text>`;
}

interface AttentionState {
  approvals: readonly { id: string; peer?: string; expiresAt: number }[];
  permissionDefaults: readonly { peer: string }[];
  peers: Record<string, { state?: string; attached?: boolean; needsReview?: number; heldBy?: string }>;
  budget: NonNullable<NeedsInput["budget"]>;
  attentionMessages?: readonly { id?: string; peer?: string; important: boolean; since?: number }[];
  storageBlocked?: boolean;
  recoveryNeed?: { id?: string; running: boolean; since?: number };
  queue?: readonly { id: string; peer?: string; state: string }[];
  attentionFacts?: { kind: "review" | "offline" | "stall" | "offer" | "escalation"; id: number; peer?: string }[];
  /** #1053: open questions; only the set, the peer and the time reach the model. */
  questions?: readonly { set: string; peer: string; created: number }[];
  /** #1054: unread results from the hub (ids, peers and settle times only). */
  results?: readonly { id: string; peer?: string; since?: number }[];
}
/** Allowlisted adapter between console-owned facts and the shared body-free model. */
export function consoleNeeds(state: AttentionState, now: number): Needs {
  const input: NeedsInput = { approvals: state.approvals.map(row => ({ id: row.id, peer: row.peer, expiresAt: row.expiresAt })), defaults: state.permissionDefaults.map(row => ({ peer: row.peer })), peers: Object.fromEntries(Object.entries(state.peers).map(([peer,row]) => [peer,{ state: row.state, attached: row.attached, needsReview: row.needsReview, heldBy: row.heldBy }])), budget: Object.fromEntries(Object.entries(state.budget).map(([peer,row]) => [peer,{ ...(row.paused ? { paused: { since: row.paused.since, resetsAt: row.paused.resetsAt } } : {}), ...(Array.isArray(row.warnings) ? { warnings: row.warnings.map(w => ({ window: w.window, at: w.at })) } : {}) }])), messages: (state.attentionMessages ?? []).map(row => ({ id: row.id, peer: row.peer, important: row.important, since: row.since })), storageBlocked: state.storageBlocked, recovery: state.recoveryNeed, questions: (state.questions ?? []).map(row => ({ set: row.set, peer: row.peer, since: row.created })) };
  const result = needs({ ...input, facts: state.attentionFacts, results: state.results }, now);
  // Panel snapshots know each held row; enrich only ids, without changing the status-derived count.
  const used = new Set<string | number>();
  for (const item of result.items) if (item.kind === "delivery") {
    const eligible = (row: { id: string; peer?: string; state: string }) => row.state === "needs_review" && row.peer === item.peer && !used.has(row.id) && /^[A-Za-z0-9_.:-]{1,128}$/.test(row.id);
    const row = state.queue?.find(row => row.id === item.id && eligible(row)) ?? state.queue?.find(eligible);
    if (row) { item.id = row.id; used.add(row.id); }
    else if (item.id !== undefined) used.add(item.id);
  }
  return result;
}
// used-by: test/pet-config.test.ts
export function attentionLine(value: Needs, now = 0, blink = false, next = true): string {
  const label = value.state === "waiting" ? `! ${value.act} need you` : value.state === "blocked" ? `! blocked (${value.act})` : value.state === "review" ? `? ${value.act} for review` : value.state === "working" ? "* working" : value.state === "idle" ? "idle" : "z asleep";
  const eyes = blink && value.items.some(item => item.kind === "approval") && Math.floor(now / 1000) % 2 ? "(- -)" : "(O O)";
  return `${eyes} ${label}${value.watch ? ` +${value.watch}` : ""}${next && value.items.length ? "  n next" : ""}`;
}

/** Preserve the shipped line layout; only its trusted built-in face is selectable. */
export function characterAttentionLine(value: Needs, character: CharacterId = "stai", now = 0, blink = false, next = true, glyphs: "ascii" | "blocks" = "ascii"): string {
  const pose: PetPose = blink && value.items.some(item => item.kind === "approval") && Math.floor(now / 1000) % 2 ? "waitingBlink" : value.state;
  return petFrame(character, pose, "line", glyphs)[0]! + attentionLine(value, now, blink, next).slice(5);
}

/** Accept only body-free board facts from the authenticated status reply. */
export function attentionFacts(raw: unknown): NonNullable<AttentionState["attentionFacts"]> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap<NonNullable<AttentionState["attentionFacts"]>[number]>(row => {
    if (!row || typeof row !== "object" || !Number.isSafeInteger(row.id) || row.id < 1) return [];
    if (row.kind === "stall" && row.level === "act") return [{ kind: "stall" as const, id: row.id }];
    if (row.kind === "offer" && row.level === "act" && typeof row.peer === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(row.peer)) return [{ kind: "offer" as const, id: row.id, peer: row.peer }];
    if (row.kind === "review" && row.level === "act") return [{ kind: "review" as const, id: row.id }];
    if (row.kind === "escalation" && row.level === "act" && row.class === "judgment") return [{ kind: "escalation" as const, id: row.id }];
    if (row.kind === "offline" && row.level === "watch" && typeof row.peer === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(row.peer)) return [{ kind: "offline" as const, id: row.id, peer: row.peer }];
    return [];
  });
}

/** The unread results in the authenticated status reply's attention items: a `result` item at level `watch` with a completion id, never any text. */
export function attentionResults(raw: unknown): NonNullable<AttentionState["results"]> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap<NonNullable<AttentionState["results"]>[number]>(row => {
    if (!row || typeof row !== "object" || row.kind !== "result" || row.level !== "watch" || typeof row.id !== "string" || !/^cmp-[a-f0-9]{12}$/.test(row.id)) return [];
    return [{ id: row.id, ...(typeof row.peer === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(row.peer) ? { peer: row.peer } : {}), ...(Number.isSafeInteger(row.since) && row.since >= 0 ? { since: row.since } : {}) }];
  });
}

export function attentionCommand(item: NeedItem): string {
  if (item.kind === "result") return `ahub results${item.id ? ` --read ${item.id}` : ""}`;
  if (item.kind === "offer") return `open ${item.peer}: task #${item.id} is waiting for it; ahub task show ${item.id}`;
  if (item.kind === "stall") return typeof item.id !== "number" ? "ahub status" : `ahub task show ${item.id}; ${stallAdvice(item.id)}`;
  if (item.kind === "delivery") return `ahub queue list${item.id ? `; ahub queue show ${item.id}` : ""}`;
  if (item.kind === "review") return `ahub task show ${item.id}; ahub review ${item.id} approved|changes_requested`;
  if (item.kind === "escalation") return `ahub task show ${item.id}`;
  if (item.kind === "offline") return `ahub status; ahub task show ${item.id}; ahub task assign ${item.id} <peer>`;
  if (item.kind === "pane") return `${item.peer} waits for you in Orca: orca terminal switch --terminal ${item.id}`;
  if (item.kind === "storage") return "ahub doctor";
  if (item.kind === "recovery") return `ahub recovery status${item.id ? ` ${item.id}` : ""}`;
  if (item.kind === "budget") return "ahub budget";
  if (item.kind === "default") return "ahub permission";
  if (item.kind === "question") return `A answers it here; ahub answer lists it and ${item.id ? `ahub answer ${item.id} <question>=<option>` : "ahub answer <set> <question>=<option>"} answers`;
  return item.peer ? `ahub say @${item.peer} <message>` : "ahub console";
}
