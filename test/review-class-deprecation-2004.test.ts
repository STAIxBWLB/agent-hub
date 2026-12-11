import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rolesRow } from "../src/cli/role-doctor.ts";
import { ROLE_TEXT } from "../src/hub/hub-tools.ts";
import { parseRouting } from "../src/hub/routing.ts";

const base = '[local]\nfixed_model = "coding"\n[classes.implement]\npeers = ["codex"]\n';

test("#2004 item 3b: a [classes.review] table loads, still parses, and yields exactly one deprecation notice naming the table", () => {
  const routing = parseRouting(base + '[classes.review]\npeers = ["claude"]\n');
  expect(routing.classes.review?.peers).toEqual(["claude"]);
  const notices = (routing.retired ?? []).filter(line => line.includes("[classes.review]"));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain("delete the [classes.review] table");
  expect(routing.retired).toHaveLength(1);
});

test("#2004 item 3b: no notice without the table, and none for the unmodified shipped template", () => {
  expect(parseRouting(base).retired ?? []).toEqual([]);
  const template = readFileSync(new URL("../templates/routing.toml", import.meta.url), "utf8");
  expect(parseRouting(template).retired ?? []).toEqual([]);
});

test("#2004 item 4: a peer with the reviewer role is valid, gets no notice and doctor calls the role audit-only", () => {
  const row = rolesRow({ roles: { claude: ["conductor", "planner"], codex: ["reviewer"] }, startMode: () => undefined, rostered: () => true });
  expect(row.detail).toContain("reviewer codex");
  expect(row.detail).toContain("audit-only");
  expect(row.detail).toContain("hub_audit_report");
  expect(row.detail).not.toContain("deprecated");
  expect(ROLE_TEXT.reviewer).toContain("audit-only");
  expect(ROLE_TEXT.reviewer).toContain("not offered review work");
});
