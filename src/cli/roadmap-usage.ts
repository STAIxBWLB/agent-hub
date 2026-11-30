const optionalFields = "[--horizon now|next|later] [--order <n>] [--target <date>|none] [--parent <id>|none]";
export const ROADMAP_FORMS = {
  list: "[list] [--json]", show: "show <id> [--json]",
  new: `new --title <text> --outcome <text> ${optionalFields}`,
  edit: `edit <id> --revision <n> [--title <text>] [--outcome <text>] ${optionalFields}`,
  link: "link <id> <spec|issue|task|release> <ref>", unlink: "unlink <id> <kind> <ref>",
  order: "order <id> <n>", state: "state <id> <proposed|planned|active|done|dropped>",
  unplaced: "unplaced [--repo <owner/name>] [--json]",
  triage: "triage [--repo <owner/name>] [--list] [--json]",
  decompose: "decompose <id> [--accept <part>] [--publish [--apply --confirm <fingerprint>]] [--json]",
  accept: "accept <suggestion>", reject: "reject <suggestion>",
  importGithub: "import-github [--repo <owner/name>] [--apply] [--json]",
  check: "check [--json]", sync: "sync [--apply --confirm <fingerprint>] [--json]",
  export: "export [--write | --issue <n> [--apply --confirm <fingerprint>]] [--json]",
} as const;
export const ROADMAP_USAGE = `usage: ${Object.values(ROADMAP_FORMS).map(form => `ahub roadmap ${form}`).join(" | ")}`;
