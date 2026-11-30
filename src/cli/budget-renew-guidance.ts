import type { AdapterDefinition } from "../adapters/registry-types.ts";

const peerId = (value: unknown): value is string => typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value);
const errors = [
  "only the person may renew quota; run ahub budget renew in a person terminal",
  "renew requires a peer and exactly one mode; run ahub budget renew <peer> --reset or --switched",
  "unknown peer; choose a peer shown by ahub budget",
  "this peer has no renewable quota; inspect ahub budget",
  "quota was not renewed during recovery or shutdown; retry when the hub is ready",
  "quota renewal did not finish; inspect ahub budget and retry when the hub is ready",
  "budget renewal was not saved; a task handoff may still be running. Check ahub status and retry ahub budget renew after the handoff settles",
];
const codexUnverified = "Codex thread continuity after switching accounts is unverified. Check the checkpoint and task board before restarting.";

interface RenewStatus {
  projectId?: unknown;
  peers?: Record<string, { state?: string }>;
}

export interface BudgetRenewalView {
  ok: boolean;
  account?: string;
  mode: "reset" | "switched";
  homes?: { peer: string; result: "different" | "unknown" }[];
  moved?: { id: number; role: "owner" | "reviewer"; to: string | null; from?: string }[];
  lines: string[];
}

export function budgetRenewalScope(projectId: unknown): string | undefined {
  if (typeof projectId === "string" && /^p_[0-9a-f]+$/.test(projectId)) return `ahub --project ${projectId}`;
}

export function budgetRenewalView(input: {
  peer: string;
  mode: BudgetRenewalView["mode"];
  reply: any;
  status: RenewStatus;
  callerHomeIssue?: string;
  definition: (peer: string) => AdapterDefinition | undefined;
}): BudgetRenewalView {
  const { peer, mode, reply, status, callerHomeIssue, definition } = input;
  const scope = budgetRenewalScope(status.projectId);
  const lines: string[] = [];
  const readStatus = scope && `${scope} status`;
  const renew = scope && `${scope} budget renew ${peer} --${mode}`;
  const account = peerId(reply.account) ? reply.account : undefined;
  const active = Object.entries(status.peers ?? {}).filter(([id, row]) =>
    peerId(id) && ["idle", "busy", "paused", "starting"].includes(row?.state ?? ""));
  const launch = (id: string): string | undefined => {
    const def = definition(id);
    const command = def?.cli.command;
    if (!scope || !peerId(command) || !def?.cli.entry) return undefined;
    return `${scope} ${command}${id === command ? "" : ` --as ${id}`}`;
  };

  if (reply.ok !== true) {
    const homes: NonNullable<BudgetRenewalView["homes"]> = Array.isArray(reply.homes)
      ? reply.homes.flatMap((row: any) => peerId(row?.peer) && (row.result === "different" || row.result === "unknown")
        ? [{ peer: row.peer, result: row.result }] : [])
      : [];
    if (!homes.length) {
      lines.push(errors.find(error => error === reply.error) ?? "Quota was not renewed. Check the running hub with ahub status and upgrade it if it does not support budget renewal.");
      return { ok: false, mode, lines };
    }
    lines.push("Codex quota was not renewed. Any existing budget pause stays in place.");
    for (const row of homes) lines.push(`${row.peer}: Codex home ${row.result}.`);
    if (homes.some(row => row.result === "unknown")) {
      lines.push(callerHomeIssue ?? "At least one hub-side home could not be verified. Wait for any active Codex review to finish and check the selected home before retrying.");
      if (renew) lines.push(`Retry from the shell where the Codex home is selected: ${renew}`);
      return { ok: false, mode, homes, lines };
    }

    lines.push(codexUnverified,
      "This stops the whole project hub. Hub-run agents stop and running turns may be interrupted. Down waits for shutdown, not for turns to finish. It can refuse if hub ownership or lifecycle admission is unavailable. Finish active turns first.");
    const codex = active.filter(([id]) => definition(id)?.start.daemonPort === "codex-appserver").map(([id]) => id);
    if (definition(peer)?.start.daemonPort === "codex-appserver" && !codex.includes(peer)) codex.push(peer);
    if (!codex.length) codex.push("codex");
    const firstId = codex[0]!;
    const first = launch(firstId);
    if (!scope || !renew || !first) {
      lines.push("The project or Codex startup command could not be verified. Use ahub status to check the project, then retry renewal.");
      return { ok: false, mode, homes, lines };
    }
    const down = `${scope} down`, up = `${scope} up --no-agents --no-console`;
    lines.push("Run this outside any agent session, in the same shell where the new Codex home is selected.",
      `${down} && ${up} && ${renew} && ${first}`,
      `If down fails or refuses, check the hub before retrying: ${readStatus}`,
      `If up fails after down, the renewal has not run. Check ${readStatus}, then retry ${up} before ${renew}.`,
      `If renewal refuses, the new hub is running with no default agents started. Check the cause, then retry ${renew}. Only launch Codex after it succeeds.`,
      `If the Codex launch fails after renewal succeeded, check ${readStatus} for its process and quota. Retry ${first} when the peer is offline.`);
    const others = active.map(([id]) => id).filter(id =>
      id !== firstId && definition(id)?.start.daemonPort !== "reviewer-print");
    if (others.length) lines.push("Reopen non-Codex sessions even if renewal needs another attempt. Launch remaining Codex peers after renewal succeeds, from the new-home shell. Use another terminal if a launch takes over this one.");
    for (const id of others) {
      const adapter = definition(id);
      const command = adapter?.start.daemonPort === "codex-appserver" || adapter?.start.forms.length === 1 ? launch(id) : undefined;
      lines.push(command ? `${id}: ${command}` : `${id}: reopen or reconnect its session; the hub could not verify a start command. Check ${readStatus}.`);
      if (command && adapter?.transport === "claude-channel") lines.push("This Claude command does not request the earlier conversation.");
    }
    return { ok: false, mode, homes, lines };
  }

  const moved: NonNullable<BudgetRenewalView["moved"]> = Array.isArray(reply.moved)
    ? reply.moved.flatMap((row: any) => Number.isSafeInteger(row?.id) && row.id > 0 && (row.role === "owner" || row.role === "reviewer")
      ? [{ id: row.id, role: row.role, to: peerId(row.to) ? row.to : null, ...(peerId(row.from) ? { from: row.from } : {}) }] : [])
    : [];
  const claudeSoftGateOff = mode === "switched" && typeof reply.softQuota === "string";
  lines.push(`${account ?? peer} quota renewed.${claudeSoftGateOff ? "" : " The budget gate remains active."}`);
  for (const row of moved) {
    lines.push(`Task ${row.id}: ${row.role} stays with ${row.to ?? "no assigned peer"}.`);
    if (scope && row.from && definition(row.from)) lines.push(`After checking the board, take it back with: ${scope} task assign ${row.id} ${row.from} --role ${row.role}`);
    else if (scope) lines.push(`The earlier peer is unavailable or was not recorded. Check the task before reassigning: ${scope} task show ${row.id}`);
  }
  if (claudeSoftGateOff) {
    lines.push("Claude quota stays unknown after switching. Its soft gate is off. A hard refusal still pauses Claude, and you can supply a value with ahub budget set.");
  }
  if (reply.homeComparison === "same") {
    const pending = Array.isArray(reply.pending) ? reply.pending.filter(peerId) : [];
    lines.push(codexUnverified, "Matching homes do not prove that an existing app-server loaded the new login. Its soft readings are ignored until a process started after renewal reports quota.");
    for (const id of pending) {
      const command = launch(id);
      if (!command) continue;
      if (active.some(([activeId]) => activeId === id)) {
        lines.push(`${id}: finish or stop its current turn, exit its own Codex TUI, and wait for offline in ${readStatus}. Then run: ${command}`);
      } else lines.push(`${id}: start it when needed with: ${command}`);
    }
  }
  return { ok: true, ...(account ? { account } : {}), mode, moved, lines };
}
