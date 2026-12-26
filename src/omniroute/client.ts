import { ProfileLocality } from "./serving-evidence.ts";
import { ManagedRoutes } from "./managed-routes.ts";
import { readGatewayEndpoint } from "./gateway-endpoint.ts";
import { accessServiceHeaders, readSecretFile, type AccessServiceTokenConfig } from "./access.ts";
import { normalizeUsage, safeModelLabel, type NormalizedUsage } from "./usage.ts";

export interface OmniRouteConfig extends AccessServiceTokenConfig {
  /** Candidate base URLs ending in /v1, in order of preference. `AGENTHUB_OMNIROUTE_URL` replaces the list. */
  urls: string[];
  /** Used when `OMNIROUTE_API_KEY` is not set. */
  api_key_file?: string;
}
/** An empty project list follows the trusted machine gateway unless overridden by the environment. */
export const DEFAULT_OMNIROUTE: OmniRouteConfig = { urls: [], access_hosts: [] };

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  /** Internal local-tool outcome, consumed by route normalization and omitted from provider transport. */
  is_error?: boolean;
}
export interface ChatResult {
  /** Internal routing telemetry id, never part of a provider payload. */
  routeDecision?: string;
  message: ChatMessage;
  /** Usage counters returned by the provider, when valid. No missing counter is inferred as zero. */
  usage?: NormalizedUsage;
  /** Model named by the completed response, when the gateway reports it. */
  servedModel?: string;
  /** Positive metadata only when the raw response identity required no normalization. */
  servedModelExact?: true;
  /** `x-omniroute-provider` (direct path) */
  provider?: string;
}
export interface ChatOptions {
  /** Refuse a changed/off-campus gateway immediately before transport. */
  onCampusOnly?: boolean;
  signal?: AbortSignal;
  /** Revalidate the admitted profile even for a Table request with no effort. */
  assertCurrent?: () => void;
  /** Host-screened route effort, checked again after gateway discovery. */
  decisionChoice?: { effort: string; assertCurrent(): void };
}
type ChatRequest = { model: string; messages: ChatMessage[]; tools?: unknown[]; max_tokens?: number; temperature?: number; reasoning_effort?: string };

export class GatewayInventoryError extends Error {
  override readonly name = "GatewayInventoryError";

  constructor(message: string, readonly missingKey = false) { super(message); }
}

/** Keep caller-specific fallback wording while preserving the actionable keyless probe failure. */
export function gatewayUnavailable(gateway: Partial<Pick<OmniRoute, "probeFailure">>, fallback: string): Error {
  const failure = gateway.probeFailure?.();
  return failure?.missingKey ? failure : new Error(fallback);
}

const ACCESS_TOKEN_FILES = "omniroute.cf_client_id_file and omniroute.cf_client_secret_file in .agenthub/config.local.json";
const ACCESS_TOKEN_HINT = `Access service token missing or unreadable: set ${ACCESS_TOKEN_FILES}`;
const MODEL_ENDPOINT_HINT = "check that the configured gateway base serves an OpenAI-compatible /models endpoint";
const API_KEY_HINT = "no OmniRoute API key (set OMNIROUTE_API_KEY or omniroute.api_key_file)";

/** L3 client. Secrets are read here and go nowhere but request headers: never into logs, errors or return values. */
export class OmniRoute {
  private live: string | undefined;
  private selection?: string;
  private generation = 0;
  readonly managed = process.env.AGENTHUB_DOT_SERVING === undefined ? undefined :
    new ManagedRoutes(process.env.AGENTHUB_DOT_SERVING, () => this.gatewayStatus(), (url, key) => this.readInventory(url, key));

  managedStatus() { return this.managed?.status(); }

  withGeneration<T>(run: () => Promise<T>): Promise<T> {
    return this.managed ? this.managed.withGeneration(run) : run();
  }

  gatewayStatus(inspect = false) {
    const env = process.env.AGENTHUB_OMNIROUTE_URL;
    const pin = this.cfg.urls.length > 0;
    const machine = inspect || (!env && !pin) ? readGatewayEndpoint(this.log) : undefined;
    const source = env ? "env" : pin ? "project" : machine?.urls.length ? "machine record" : "none";
    return { source, urls: env ? [env] : pin ? this.cfg.urls : machine?.urls ?? [],
      gateway: machine?.gateway, warning: machine?.warning, pinned: pin && !!machine?.urls.length && !machine.warning };
  }
  private inventoryProbeFailure: GatewayInventoryError | undefined;

  constructor(
    private readonly cfg: OmniRouteConfig = DEFAULT_OMNIROUTE,
    private readonly log: (line: string) => void = () => {},
  ) {}

  apiKey(): string {
    return process.env.OMNIROUTE_API_KEY?.trim() || readSecretFile(this.cfg.api_key_file);
  }

  /** Is this URL behind Cloudflare Access, i.e. reached by leaving the campus network? */
  isAccessHost(url: string): boolean {
    try {
      return this.cfg.access_hosts.includes(new URL(url).hostname);
    } catch {
      return true; // unparseable: not something to send PII to
    }
  }

  /**
   * Positively confirmed: a gateway answered and it is not behind Access. "Unknown" is not "on campus": with no healthy
   * candidate a later probe may land on the off-campus URL, so PII decisions use this, never `!offCampus()`.
   */
  async onCampus(): Promise<boolean> {
    if (this.managed) {
      try {
        const { base, routes } = await this.managed.refresh();
        return !this.isAccessHost(base) && Object.values(routes).every(r => r.targets.every(t => t.locality === ProfileLocality.Local));
      } catch { return false; }
    }
    const base = await this.base();
    return !!base && !this.isAccessHost(base);
  }

  /** True when the live gateway is reached through Cloudflare Access, i.e. the traffic leaves the campus network. */
  async offCampus(): Promise<boolean> {
    const base = await this.base();
    return !!base && this.cfg.access_hosts.includes(new URL(base).hostname);
  }

  /** Cloudflare Access headers, only for hosts that sit behind Access. */
  accessHeaders(url: string): Record<string, string> {
    return accessServiceHeaders(this.cfg, new URL(url));
  }

  accessTokenHint(url: string): string | undefined {
    return this.isAccessHost(url) && !this.accessHeaders(url)["CF-Access-Client-Id"] ? ACCESS_TOKEN_HINT : undefined;
  }

  probeFailure(): GatewayInventoryError | undefined {
    return this.inventoryProbeFailure;
  }

  private async readInventory(url: string, key: string): Promise<unknown[]> {
    const access = this.accessHeaders(url);
    const accessHost = this.isAccessHost(url);
    const missingAccessToken = accessHost && !access["CF-Access-Client-Id"];
    const hint = missingAccessToken ? ACCESS_TOKEN_HINT : MODEL_ENDPOINT_HINT;
    const rejectedAccessToken = `Access service token may have been rejected; recheck ${ACCESS_TOKEN_FILES}`;
    let response: Response;
    try {
      response = await fetch(`${url}/models`, {
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...access },
        redirect: "manual",
        signal: AbortSignal.timeout(4000),
      });
    } catch {
      throw new GatewayInventoryError(`gateway model inventory request failed (unreachable or timed out); check the gateway connection; ${hint}`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const authDenied = response.status === 401 || response.status === 403;
      const nextStep = accessHost && !missingAccessToken ? rejectedAccessToken : hint;
      if (!key && response.status === 401) {
        throw new GatewayInventoryError(accessHost ? `${API_KEY_HINT}; ${nextStep}` : API_KEY_HINT, true);
      }
      const redirected = response.status >= 300 && response.status < 400;
      if (redirected) {
        const detail = accessHost ? "gateway answered with a login redirect" : "gateway model inventory returned a redirect";
        throw new GatewayInventoryError(`${detail}; ${nextStep}`);
      }
      let failureHint = hint;
      if (authDenied) {
        if (accessHost) failureHint = nextStep;
        else if (key) failureHint = "recheck the OmniRoute API key in OMNIROUTE_API_KEY or omniroute.api_key_file";
      }
      throw new GatewayInventoryError(`model inventory failed: HTTP ${response.status}; ${failureHint}`);
    }
    let body: unknown;
    try { body = await response.json(); }
    catch { throw new GatewayInventoryError(`gateway model inventory returned a non-JSON response; ${hint}`); }
    if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) throw new GatewayInventoryError(`model inventory returned no model list; ${hint}`);
    return body.data;
  }

  /**
   * Pick the first configured candidate that serves a JSON model list. Probe concurrently so a slow
   * campus candidate still has a chance to win in preference order. Reuse a healthy endpoint only while its source and ordered candidates match.
   */
  async base(): Promise<string | undefined> {
    if (this.managed) {
      try {
        const snapshot = await this.managed.refresh();
        this.inventoryProbeFailure = undefined;
        return snapshot.base;
      } catch {
        if (this.managed.status().state !== "ready") this.inventoryProbeFailure = new GatewayInventoryError("managed gateway unavailable. Check dot serving adoption and gateway access in ahub doctor");
        return undefined;
      }
    }
    const { source, urls } = this.gatewayStatus();
    const candidates = urls.map(u => u.replace(/\/$/, ""));
    const selection = JSON.stringify([source, candidates]);
    if (this.selection !== selection) {
      this.selection = selection;
      this.generation++;
      this.live = undefined;
      this.inventoryProbeFailure = undefined;
    }
    if (this.live) return this.live;
    const generation = this.generation;
    const key = this.apiKey();
    const round = () => Promise.all(candidates.map(async url => {
      try {
        await this.readInventory(url, key);
        return { url };
      } catch (error) {
        return { error: error instanceof GatewayInventoryError ? error : undefined, access: this.isAccessHost(url) };
      }
    }));
    let results = await round();
    // The first request over an idle VPN tunnel can stall past the timeout and work a second later (seen live, twice).
    if (candidates.length && !results.some(result => result.url)) results = await round();
    const url = results.find(result => result.url)?.url;
    if (generation !== this.generation) return url; // An older in-flight probe cannot replace the new selection.
    this.inventoryProbeFailure = url ? undefined
      : results.find(result => result.error?.missingKey)?.error
        ?? results.find(result => result.access && result.error)?.error ?? results.find(result => result.error)?.error;
    if (url) {
      this.log(`omniroute: using ${new URL(url).host} (source: ${source})`);
      return (this.live = url);
    }
    this.log(candidates.length ? `omniroute: no candidate is healthy (source: ${source}; ${candidates.map((u) => new URL(u).host).join(", ")})` : "omniroute: no gateway configured (omniroute.urls in .agenthub/config.json, or AGENTHUB_OMNIROUTE_URL); see dot ai gateway use");
    return undefined;
  }

  /** Authenticated model inventory; upstream response bodies never enter diagnostics. */
  async models(): Promise<string[]> {
    if (this.managed) {
      const snapshot = await this.managed.refresh();
      return [...new Set([...snapshot.inventory, ...Object.keys(snapshot.routes)])];
    }
    const base = await this.base();
    if (!base) throw this.probeFailure() ?? new GatewayInventoryError("no model gateway is configured or reachable (see ahub doctor)");
    const key = this.apiKey();
    if (!key) throw new GatewayInventoryError(API_KEY_HINT, true);
    const data = await this.readInventory(base, key);
    return data.flatMap((m) => m && typeof m === "object" && "id" in m && typeof m.id === "string" ? [m.id] : []);
  }

  hasProbeConfiguration(): boolean {
    return !!(this.managed || this.gatewayStatus().urls.length || this.cfg.api_key_file || this.apiKey());
  }

  /** A route without a configured gateway is skipped; a partly configured or unreachable one fails. */
  async probeConfiguredModel(model: string): Promise<"ok" | "skip" | "failed"> {
    if (!this.hasProbeConfiguration()) return "skip";
    try {
      await this.checkModel(model);
      return "ok";
    } catch {
      return "failed";
    }
  }

  /** A listed model can still lack provider credentials: prove it accepts a minimal call before attaching. */
  async checkModel(model: string, inventory?: string[]): Promise<void> {
    if (!(inventory ?? await this.models()).includes(model)) throw new Error(`model ${model} is not served by the gateway`);
    try {
      await this.chat({ model, messages: [{ role: "user", content: "agent-hub model availability check: reply OK" }], max_tokens: 1 }, { signal: AbortSignal.timeout(10_000) });
    } catch {
      throw new Error(`model ${model} is not usable (availability call failed; check gateway credentials and provider health)`);
    }
  }

  async chat(body: ChatRequest, opts: ChatOptions = {}): Promise<ChatResult> {
    const selected = await this.managed?.prepare(body.model, body);
    const base = selected?.base ?? await this.base();
    if (!base) throw gatewayUnavailable(this, "no model gateway is configured or reachable (omniroute.urls in .agenthub/config.json; see ahub doctor)");
    if (opts.onCampusOnly && (this.isAccessHost(base) || selected?.declaredLocal === false)) throw new Error("PII model calls require the confirmed campus gateway");
    opts.assertCurrent?.();
    if (opts.decisionChoice) {
      opts.decisionChoice.assertCurrent();
      body = { ...body, reasoning_effort: opts.decisionChoice.effort };
    }
    if (selected) {
      const result = await this.chatAt(base, { ...body, model: selected.model, max_tokens: selected.maxTokens }, opts, true, selected.authorize);
      selected.observe(result.servedModel);
      return result;
    }
    return this.chatAt(base, body, opts);
  }

  /** A single endpoint and model for a confined experiment, with no route selection after admission. */
  async pinCampusChat(model: string): Promise<(body: Omit<ChatRequest, "model">, signal: AbortSignal) => Promise<ChatResult>> {
    if (this.managed) {
      const snapshot = await this.managed.refresh();
      if (this.isAccessHost(snapshot.base)) throw new Error("campus gateway unavailable (Access endpoint selected). Run ahub doctor on campus");
      return async (body, signal) => {
        return this.withGeneration(async () => {
          this.managed!.assert(snapshot);
          return this.chat({ ...body, model }, { signal, onCampusOnly: true });
        });
      };
    }
    const onCampus = await this.onCampus();
    const base = this.live;
    if (!base) throw gatewayUnavailable(this, "campus gateway unavailable (no healthy endpoint); run ahub doctor");
    if (this.isAccessHost(base)) throw new Error("campus gateway unavailable (Access endpoint selected); run ahub doctor on campus");
    if (!onCampus) throw new Error("campus gateway unavailable (campus connection unconfirmed); run ahub doctor");
    return (body, signal) => this.chatAt(base, { ...body, model }, { signal }, true);
  }

  private async chatAt(base: string, body: ChatRequest, opts: ChatOptions, pinned = false, authorize?: (headers: Record<string, string>) => void): Promise<ChatResult> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (authorize) authorize(headers);
    else {
      const key = this.apiKey();
      if (!key) throw new Error(API_KEY_HINT);
      headers.authorization = `Bearer ${key}`;
    }
    Object.assign(headers, this.accessHeaders(base));
    let res: Response;
    try {
      res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        ...(pinned ? { redirect: "error" as const } : {}),
        headers,
        body: JSON.stringify({ ...body, messages: body.messages.map(({ is_error: _internalError, ...message }) => message), stream: false }),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (e) {
      if (!pinned && this.live === base) this.live = undefined; // probe again next time: the VPN may have dropped
      throw e;
    }
    if (!res.ok) throw new Error(`model call failed: HTTP ${res.status}${pinned ? "" : ` ${(await res.text()).slice(0, 300)}`}`);
    const json = (await res.json()) as { choices?: { message?: ChatMessage }[]; usage?: unknown; model?: unknown };
    const message = json.choices?.[0]?.message;
    if (!message) throw new Error("model call returned no message");
    const provider = res.headers.get("x-omniroute-provider") ?? undefined;
    const servedModel = safeModelLabel(json.model);
    const safeProvider = safeModelLabel(provider);
    const usage = normalizeUsage(json.usage);
    // reasoning_content and other extras are dropped here: only role, content and tool_calls travel on.
    return {
      message: { role: "assistant", content: message.content ?? null, ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) },
      ...(usage ? { usage } : {}),
      ...(safeProvider ? { provider: safeProvider } : {}),
      ...(servedModel ? { servedModel } : {}),
      ...(servedModel && json.model === servedModel ? { servedModelExact: true as const } : {}),
    };
  }
}
