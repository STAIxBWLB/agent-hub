import { PreEffectToolRefusal } from "./tool-refusal.ts";
import { spawn } from "node:child_process";
import { hostExecutable } from "./host-executable.ts";
import type { Task } from "./board.ts";
import type { RuleEvidence } from "./contract-evidence.ts";
import type { SpecsCoverReport } from "./specs.ts";
import { childEnv, stopOwnedProcess, trackGroup } from "./child-process.ts";

const BODY_LIMIT = 64 * 1024, RESULT_LIMIT = 80 * 1024, STDOUT_LIMIT = 512 * 1024;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
interface SpecResult { number: number; title: string; state: string; updated_at: string; html_url: string; body: string; }
/** PATH/shorter timeout are host-owned fixture seams, never tool inputs. */
interface SpecOptions { path?: string; timeoutMs?: number; projectDir?: string; }
interface FetchSpecOptions extends SpecOptions { screen: (whole: string) => boolean | Promise<boolean>; }
/** Canonical owner/repo identity accepted by the fixed github.com fetch boundary. */
export const isGitHubRepository = (repo: unknown): repo is string => typeof repo === "string" && REPO.test(repo);
function validRepo(repo: string): void { if (!isGitHubRepository(repo)) throw new PreEffectToolRefusal("other repository"); }

/** Resolve only task-bound issue references; foreign references never fall through to local #N. */
export function specRefs(task: Pick<Task, "title" | "detail" | "refs"> & Partial<Pick<Task, "external">>, repo: string, options: { bareTitle?: boolean } = {}): number[] {
  const references: { repo?: string; number: number }[] = [];
  // Bare detail numbers name hub tasks. File paths are not issue references.
  for (const section of [{ text: task.title, bare: true }, { text: task.detail, bare: false }]) {
    for (const match of section.text.matchAll(/(?<![A-Za-z0-9_./-])(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\b|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)\b|#([1-9][0-9]*)\b)/g)) {
      const qualified = match[1] ?? match[3];
      if (!qualified && (!section.bare || options.bareTitle === false)) continue;
      references.push({ repo: qualified, number: Number(match[2] ?? match[4] ?? match[5]) });
    }
  }
  if (!references.length && task.external === undefined && !task.refs.repo) return [];
  validRepo(repo);
  if (task.refs.repo && task.refs.repo.toLowerCase() !== repo.toLowerCase()) throw new PreEffectToolRefusal("other repository");
  const issues = new Set<number>();
  if (task.external !== undefined) {
    const source = task.external;
    if (!source || source.provider !== "github" || typeof source.repo !== "string") throw new PreEffectToolRefusal("not found");
    validRepo(source.repo);
    if (source.repo.toLowerCase() !== repo.toLowerCase()) throw new PreEffectToolRefusal("other repository");
    if (!Number.isSafeInteger(source.issue) || source.issue < 1 || typeof source.url !== "string"
      || source.url.toLowerCase() !== `https://github.com/${repo}/issues/${source.issue}`.toLowerCase()) throw new PreEffectToolRefusal("not found");
    issues.add(source.issue);
  }
  for (const reference of references) {
    if (reference.repo && reference.repo.toLowerCase() !== repo.toLowerCase()) throw new PreEffectToolRefusal("other repository");
    if (!Number.isSafeInteger(reference.number)) throw new PreEffectToolRefusal("not found");
    issues.add(reference.number);
    if (issues.size > 3) throw new PreEffectToolRefusal("too many spec references");
  }
  return [...issues];
}

/**
 * #723: issue numbers a title names as a sibling repository (`agent-mem#13`) when the task's `refs.repo` is that repository.
 * The bare name must equal the repository part of `refs.repo`; nothing else is guessed, and nothing is read. A bare
 * `#N` and an `owner/repo#N` form are specRefs' business, never this function's.
 */
export function siblingTitleRefs(title: string, repo: string | undefined): number[] {
  if (!repo || !isGitHubRepository(repo)) return [];
  const name = repo.split("/")[1]!.toLowerCase(), found = new Set<number>();
  for (const match of title.matchAll(/(?<![A-Za-z0-9_./-])([A-Za-z0-9_.-]+)#([1-9][0-9]*)\b/g)) {
    if (match[1]!.toLowerCase() === name) found.add(Number(match[2]));
  }
  return [...found].slice(0, 4);
}

/** Words that precede `#N` without naming a repository (`PR#12`); never worth a refs.repo suggestion. */
const NOT_A_REPOSITORY = new Set(["pr", "pull", "issue", "issues", "task", "tasks", "bug", "fix", "phase", "step", "item", "ticket", "gh", "id", "no", "nr", "p", "s", "t", "u"]);
/**
 * #723: the qualified repository names a title carries (`owner/repo#N` as `owner/repo`, `agent-mem#13` as `agent-mem`), so
 * propose can suggest `refs.repo`. Advice only: a hit is a hint, never an identity.
 */
export function qualifiedTitleRepos(title: string): string[] {
  const found = new Set<string>();
  for (const match of title.matchAll(/(?<![A-Za-z0-9_./-])(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]*[A-Za-z][A-Za-z0-9_.-]*))#[1-9][0-9]*\b/g)) {
    const name = match[1] ?? match[2]!;
    if (match[1] ? !isGitHubRepository(name) : NOT_A_REPOSITORY.has(name.toLowerCase())) continue;
    found.add(name);
    if (found.size >= 4) break;
  }
  return [...found];
}

interface GhResult { code: number; stdout: string; }
/** One fixed-argv authenticated boundary, no shell, no retries and no retained stderr. */
function gh(args: string[], opts: SpecOptions): Promise<GhResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...childEnv(), GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", ...(opts.path === undefined ? {} : { PATH: opts.path }) };
    if (opts.path !== undefined) {
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[key];
      env.GH_CONFIG_DIR = opts.path;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(hostExecutable("gh", opts.projectDir ?? process.cwd(), opts.path ?? process.env.PATH), args, { env, detached: true, stdio: ["ignore", "pipe", "ignore"] });
      trackGroup(child);
    }
    catch { reject(new Error("gh unavailable")); return; }
    let output: Buffer[] = [], size = 0, failure: string | undefined;
    const stop = (reason: string) => {
      if (failure) return;
      failure = reason; output = [];
      void stopOwnedProcess(child, { group: true, termMs: 100, killMs: 500 }).catch(() => {});
    };
    const timeout = opts.timeoutMs === undefined || !Number.isFinite(opts.timeoutMs) ? 15_000 : Math.max(1, Math.min(15_000, opts.timeoutMs));
    const timer = setTimeout(() => stop("timeout"), timeout);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > STDOUT_LIMIT) stop("too large"); else output.push(chunk);
    });
    child.once("error", () => { clearTimeout(timer); reject(new Error("gh unavailable")); });
    child.once("close", code => {
      clearTimeout(timer);
      if (failure) reject(new Error(failure));
      else resolve({ code: code ?? 1, stdout: Buffer.concat(output).toString("utf8") });
    });
  });
}

/** Startup-only availability evidence; daemon caches it until restart. */
export async function specAvailable(opts: SpecOptions = {}): Promise<{ available: boolean; reason?: string }> {
  try {
    const result = await gh(["auth", "status", "--hostname", "github.com"], opts);
    return result.code === 0 ? { available: true } : { available: false, reason: "gh unauthenticated" };
  } catch (error) { return { available: false, reason: error instanceof Error ? error.message : "gh unavailable" }; }
}

export async function fetchSpec(repo: string, n: number, opts: FetchSpecOptions): Promise<SpecResult> {
  validRepo(repo);
  if (!Number.isSafeInteger(n) || n < 1) throw new PreEffectToolRefusal("not found");
  const raw = await gh(["api", "-X", "GET", `repos/${repo}/issues/${n}`], opts);
  let value: unknown;
  try { value = JSON.parse(raw.stdout); } catch { throw new Error(raw.code === 4 ? "unauthenticated" : "not found"); }
  if (raw.code !== 0) {
    const status = (value as { status?: unknown })?.status;
    throw new Error(raw.code === 4 || status === 401 ? "unauthenticated" : "not found");
  }
  if (!value || typeof value !== "object") throw new Error("not found");
  const row = value as Record<string, unknown>;
  if (typeof row.repository_url !== "string" || row.repository_url.toLowerCase() !== `https://api.github.com/repos/${repo}`.toLowerCase()
    || typeof row.html_url !== "string" || ![`https://github.com/${repo}/issues/${n}`, `https://github.com/${repo}/pull/${n}`].some(url => row.html_url!.toString().toLowerCase() === url.toLowerCase())) throw new PreEffectToolRefusal("other repository");
  if (row.number !== n || typeof row.title !== "string" || typeof row.state !== "string" || typeof row.updated_at !== "string" || (row.body !== null && typeof row.body !== "string")) throw new Error("not found");
  const result: SpecResult = { number: n, title: row.title, state: row.state, updated_at: row.updated_at, html_url: row.html_url, body: row.body ?? "" };
  // GET completed without task/check mutations; these explicit complete-contract refusals withhold only its result.
  const length = bytes(result.body);
  if (length > BODY_LIMIT) throw new PreEffectToolRefusal(`spec too large (${length} > 65536); ask the reviewer to put the contract in the repo`);
  if (bytes(JSON.stringify(result)) > RESULT_LIMIT) throw new PreEffectToolRefusal("too large");
  let allowed = false;
  try { allowed = await opts.screen(`${result.title}\n${result.body}`); } catch { /* policy unavailable withholds the entire spec */ }
  if (allowed !== true) throw new PreEffectToolRefusal("spec withheld by privacy policy");
  return result;
}

/** The covering rule for a criterion's paths from an existing cover report, or an explicit gap. A report that errored or was cut short cannot show a gap, so it is unknown. More than one covering spec is ambiguous and lists all of them. The rationale is looked up by each spec id. */
// used-by: test/contract-evidence.test.ts
export function criterionRule(cover: SpecsCoverReport | undefined, rationale: (specId: string) => string | null): RuleEvidence {
  if (!cover) return { state: "unknown", reason: "cover-unavailable" };
  if (cover.errors > 0 || cover.truncated) return { state: "unknown", reason: cover.errors > 0 ? "cover-errors" : "cover-truncated" };
  const specs = [...cover.specs].sort((a, b) => a.id.localeCompare(b.id)).map(spec => ({ id: spec.id, path: spec.path, title: spec.title, ...(spec.sha256 ? { sha256: spec.sha256 } : {}), rationale: rationale(spec.id) }));
  if (!specs.length) return { state: "gap" };
  const [only] = specs;
  return specs.length === 1 && only ? { state: "covered", spec: { id: only.id, path: only.path, title: only.title, ...(only.sha256 ? { sha256: only.sha256 } : {}) }, rationale: only.rationale } : { state: "ambiguous", specs };
}
