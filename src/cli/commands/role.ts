import { loadRoleCatalog } from "../../hub/roles.ts";
import { type SettingRow } from "../../hub/settings.ts";
import { paint } from "../console-state.ts";
import type { CommandContext } from "../command-context.ts";

export async function run(context: CommandContext) {
    const { args, connect, cwd, peerDefinition, requireNamedPeerFeature, takeFlags } = context;
    const fail: CommandContext["fail"] = context.fail;
    const catalog = loadRoleCatalog(cwd);
    if (args[0] === "list") {
      const { one, rest } = takeFlags(args.slice(1), ["--group"], []);
      if (rest.length) fail("usage: ahub role list [--group <group>]");
      return console.log(paint([{ text: JSON.stringify({ roles: [...catalog.roles.values()].filter(role => !one["--group"] || role.group === one["--group"]).map(({ body: _body, review: _review, ...role }) => role), errors: catalog.errors }, null, 2) }], false));
    }
    if (args[0] === "show" && args.length === 2) {
      const role = catalog.roles.get(args[1]!); if (!role) fail("unknown catalog role; run ahub role list");
      return console.log(paint([{ text: JSON.stringify(role, null, 2) }], false));
    }
    if (["assign", "clear"].includes(args[0] ?? "")) {
      const [op, peer, id] = args;
      if (!peer || !peerDefinition(peer) || !id && op === "assign" || args.length > 3) fail("usage: ahub role assign <peer> <id> | clear <peer> [<id>]");
      const hub = await connect();
      try {
        requireNamedPeerFeature(hub, peer);
        const view = await hub.request({ t: "settings_get" }); if (!view.ok) fail(view.error);
        const row = (view.rows as SettingRow[]).find(row => row.key === `catalog_roles.${peer}`); if (!row) fail("this hub does not support catalog role settings");
        const current = Array.isArray(row!.pending) ? row!.pending : Array.isArray(row!.value) ? row!.value : [];
        const value = op === "assign" ? [...new Set([...current, id!])] : id ? current.filter(role => role !== id) : [];
        const reply = await hub.request({ t: "settings_set", key: row!.key, value }); if (!reply.ok) fail(reply.error); console.log(reply.text);
      } finally { hub.close(); }
      return;
    }
    fail("usage: ahub role list [--group <group>] | show <id> | assign <peer> <id> | clear <peer> [<id>]");
  }
