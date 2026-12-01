// OmniRoute Web Search — server half.
//
// A direct port of the DSH plugin's gateway client and tool bodies. Six model
// tools over the OmniRoute gateway, ported from the OpenWebUI tool
// `omniroute_search` (v2.1.0): search_web, fetch_page, fetch_full,
// rerank_documents, semantic_rank, check_quota. The balancing modes, the
// two-plane catalog fallback, the SearXNG-compatible direct path, the quota
// report and every user-visible string are preserved.
//
// Host additions are limited to the Paseo seams: settings arrive as a resolved
// host document (read before every call), and the DSH HTTP routes became RPCs.
// The process-local balancing/cache state below mirrors the DSH module globals:
// it persists for the life of the plugin subprocess.

import type { OmnirouteValues } from "../shared/settings";
import type { ProviderCatalogEntry } from "../shared/contracts";

const KNOWN_SEARCH_PROVIDERS = [
  "serper-search",
  "brave-search",
  "perplexity-search",
  "exa-search",
  "tavily-search",
  "firecrawl",
  "google-pse-search",
  "linkup-search",
  "ollama-search",
  "searchapi-search",
  "youcom-search",
  "searxng-search",
  "zai-search",
  "duckduckgo-free",
  "searxng-direct",
];

const rrPointer = { search: 0, fetch: 0 };
const localCounts = { search: new Map<string, number>(), fetch: new Map<string, number>() };
const analyticsCache = { ts: 0, counts: {} as Record<string, number> };

// least_used needs the resolved settings for the analytics TTL; the original
// read module-level valves. Keep the live resolved section visible to the
// balancing helpers that run outside a tool closure.
let ACTIVE_VALUES: OmnirouteValues | null = null;

export function withSettings<T>(values: OmnirouteValues, run: () => T): T {
  const previous = ACTIVE_VALUES;
  ACTIVE_VALUES = values;
  try {
    return run();
  } finally {
    ACTIVE_VALUES = previous;
  }
}

function parseCsv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function dedupe(items: string[]): string[] {
  return [...new Set(items.filter((item) => item.length > 0))];
}

/* ------------------------------------------------------------ gateway client */

/**
 * `AbortSignal.timeout`, which Node has had since 18.17 but some bundled
 * @types/node releases omit. The fallback aborts with a plain signal; the
 * gateway client only reads `response`/`text()`, so the abort reason does not
 * change a tool result.
 */
function timeoutSignal(seconds: number): AbortSignal {
  const timeout = (AbortSignal as unknown as { timeout?: (milliseconds: number) => AbortSignal })
    .timeout;
  if (typeof timeout === "function") return timeout.call(AbortSignal, seconds * 1000);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), seconds * 1000).unref?.();
  return controller.signal;
}

interface GatewayInit {
  method: string;
  body?: string;
  headers?: Record<string, string>;
}

async function gatewayRequest(
  values: OmnirouteValues,
  path: string,
  init: GatewayInit,
  timeoutSeconds: number,
): Promise<any> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers ?? {}),
  };
  if (values.apiKey) headers.Authorization = `Bearer ${values.apiKey}`;
  const response = await fetch(values.omnirouteUrl.replace(/\/+$/u, "") + path, {
    ...init,
    headers,
    signal: timeoutSignal(timeoutSeconds),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${text.slice(0, 160)}`);
  }
  return text.length > 0 ? JSON.parse(text) : {};
}

async function gatewayPost(
  values: OmnirouteValues,
  path: string,
  payload: unknown,
  timeoutSeconds?: number,
): Promise<any> {
  return gatewayRequest(
    values,
    path,
    { method: "POST", body: JSON.stringify(payload) },
    timeoutSeconds ?? values.timeoutSeconds,
  );
}

async function gatewayGet(
  values: OmnirouteValues,
  path: string,
  timeoutSeconds?: number,
): Promise<any> {
  return gatewayRequest(values, path, { method: "GET" }, timeoutSeconds ?? values.timeoutSeconds);
}

/** provider -> logged-call count from OmniRoute analytics (TTL-cached). */
async function analyticsCounts(
  values: OmnirouteValues,
  force = false,
): Promise<Record<string, number>> {
  const now = Date.now() / 1000;
  if (!force && analyticsCache.ts !== 0 && now - analyticsCache.ts < values.analyticsTtlSeconds) {
    return analyticsCache.counts;
  }
  try {
    const counts = await gatewayGet(values, "/api/v1/search/analytics", 10);
    const out: Record<string, number> = {};
    for (const [provider, entry] of Object.entries(counts.byProvider ?? {})) {
      out[provider] = (entry as { count?: number } | undefined)?.count ?? 0;
    }
    analyticsCache.ts = now;
    analyticsCache.counts = out;
    return out;
  } catch {
    return force ? {} : analyticsCache.counts;
  }
}

/** provider -> { pct, reset } learned rate limits; empty until OmniRoute observes a 429. */
async function quotaStatus(
  values: OmnirouteValues,
): Promise<Record<string, { pct: number | null; reset: unknown }>> {
  try {
    const data = await gatewayGet(values, "/api/usage/quota", 10);
    const out: Record<string, { pct: number | null; reset: unknown }> = {};
    for (const entry of (data.providers ?? []) as Array<Record<string, any>>) {
      const provider = entry.provider;
      if (!provider) continue;
      const pct = typeof entry.percentRemaining === "number" ? entry.percentRemaining : null;
      const current = out[provider];
      if (current === undefined || (pct !== null && (current.pct === null || pct < current.pct))) {
        out[provider] = { pct, reset: entry.resetAt };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** The user's own fallback cap map (`monthlyLimits`), parsed defensively. */
function parseLimits(values: OmnirouteValues): Record<string, number> {
  try {
    return JSON.parse(values.monthlyLimits || "{}");
  } catch {
    return {};
  }
}

/** True when OmniRoute's MANAGEMENT plane rejected the credential. */
function isManagementAuthError(message: unknown): boolean {
  return /HTTP (401|403)\b/u.test(String(message ?? ""));
}

/**
 * Live provider catalog, TTL-cached 60 s.
 *
 * Two sources, because OmniRoute splits them across two auth planes:
 *
 * 1. `GET /api/search/providers` — the FULL registry catalog: `kind`
 *    (search|fetch), exact `freeMonthlyQuota` caps and live `status` for BOTH
 *    pools. This route sits on the MANAGEMENT plane, so it answers
 *    `401 AUTH_001 Authentication required` (or `403 Invalid management
 *    token`) unless the configured `apiKey` carries the `manage`/`admin`
 *    scope. A plain client key is NOT enough — this is the 401 users hit.
 *
 * 2. `GET /api/v1/search` — the PUBLIC client-API catalog. Always reachable
 *    while client-API key enforcement is off, and it lists every SEARCH
 *    provider id/name/search_types, but carries no kind, no caps and no
 *    status. We rebuild what we can from this plugin's own configuration
 *    (`fetchProviders` for the fetch pool, `monthlyLimits` for caps) so the
 *    quota report and the card's provider buttons degrade to a usable table
 *    instead of failing with a raw 401.
 */
export interface CatalogState {
  key: string;
  ts: number;
  catalog: ProviderCatalogEntry[];
  source: "management" | "public" | "none";
  error: string;
}

const catalogCache: CatalogState = {
  key: "",
  ts: 0,
  catalog: [],
  source: "none",
  error: "",
};

/**
 * Cache identity. The catalog's FIDELITY depends on the credential, so a
 * cache populated without a manage-scoped key must never be served to a call
 * that has one (and vice versa) — keying only on time would pin the first
 * caller's degraded view for the whole TTL, including right after the user
 * pastes a manage key into the settings card.
 */
function catalogCacheKey(values: OmnirouteValues): string {
  return `${values.omnirouteUrl.replace(/\/+$/u, "")}|${values.apiKey ? "keyed" : "anon"}`;
}

export async function providerCatalog(values: OmnirouteValues): Promise<CatalogState> {
  const now = Date.now() / 1000;
  const key = catalogCacheKey(values);
  if (
    key === catalogCache.key &&
    now - catalogCache.ts < 60 &&
    catalogCache.catalog.length > 0
  ) {
    return catalogCache;
  }
  if (key !== catalogCache.key) {
    catalogCache.key = key;
    catalogCache.catalog = [];
    catalogCache.source = "none";
    catalogCache.error = "";
  }

  // 1. Management plane — full fidelity (needs a manage/admin-scoped key).
  try {
    const data = await gatewayGet(values, "/api/search/providers", 10);
    const providers: ProviderCatalogEntry[] = ((data.providers ?? []) as Array<Record<string, any>>).map(
      (provider) => ({
        id: provider.id,
        name: provider.name || provider.id,
        kind: provider.kind || "search",
        cap: provider.freeMonthlyQuota ?? 0,
        costPerQuery: provider.costPerQuery ?? 0,
        status: provider.status || "unknown",
        searchTypes: provider.searchTypes ?? [],
        fetchFormats: provider.fetchFormats ?? [],
      }),
    );
    if (providers.length > 0) {
      catalogCache.ts = now;
      catalogCache.catalog = providers;
      catalogCache.source = "management";
      catalogCache.error = "";
      return catalogCache;
    }
  } catch (error) {
    catalogCache.error = error instanceof Error ? error.message : String(error);
  }

  // 2. Public client-API catalog — degraded but always reachable.
  try {
    const data = await gatewayGet(values, "/api/v1/search", 10);
    const limits = parseLimits(values);
    const providers: ProviderCatalogEntry[] = [];
    for (const provider of (data.data ?? []) as Array<Record<string, any>>) {
      if (!provider?.id) continue;
      providers.push({
        id: provider.id,
        name: provider.name || provider.id,
        kind: "search",
        // Undefined (not 0) when the user's monthlyLimits has no entry: an
        // unknown cap must render as "—", never as a reached cap.
        cap: limits[provider.id],
        costPerQuery: 0,
        status: "unknown",
        searchTypes: provider.search_types ?? [],
        fetchFormats: [],
      });
    }
    // No public endpoint lists fetch providers, so infer the pool from this
    // plugin's own configured fetchProviders order. A provider in both pools
    // (firecrawl, tavily-search) intentionally gets two rows, exactly as the
    // management catalog reports it.
    for (const id of parseCsv(values.fetchProviders)) {
      providers.push({
        id,
        name: id,
        kind: "fetch",
        cap: limits[id],
        costPerQuery: 0,
        status: "unknown",
        searchTypes: [],
        fetchFormats: [],
      });
    }
    if (providers.length > 0) {
      catalogCache.ts = now;
      catalogCache.catalog = providers;
      catalogCache.source = "public";
      return catalogCache;
    }
  } catch (error) {
    if (!catalogCache.error) {
      catalogCache.error = error instanceof Error ? error.message : String(error);
    }
  }

  catalogCache.ts = now;
  return catalogCache;
}

/**
 * Why the catalog is degraded, plus the exact fix. Empty when the management
 * catalog loaded normally. Surfaced in the quota report and by the card's
 * provider buttons, so a 401 is explained rather than echoed raw.
 */
export function catalogNote(
  values: OmnirouteValues,
  source: CatalogState["source"],
  error: string,
): string {
  if (source === "management") return "";
  const fix =
    "Fix: set Settings → Plugins → OmniRoute Web Search → apiKey to a key carrying the `manage` " +
    "(or `admin`) scope (OmniRoute → Dashboard → API Keys).";
  if (source === "public") {
    // Order matters: an empty apiKey ALSO yields a 401 from the management
    // plane, so test for the missing key first or the note misattributes it.
    // isManagementAuthError separates a credential problem (401/403) from a
    // gateway that is down or timing out, so the advice stays accurate.
    const cause = isManagementAuthError(error)
      ? values.apiKey
        ? "the configured apiKey was rejected by OmniRoute's management plane (401/403)"
        : "no apiKey is configured, so management-only routes answer 401 AUTH_001"
      : "the management catalog request failed (gateway unreachable or timed out)";
    return `⚠️ Degraded provider catalog (public /api/v1/search only): ${cause}. Caps fall back to the configured monthlyLimits map; provider status is unknown. ${fix}`;
  }
  return `⚠️ Provider catalog unavailable (both /api/search/providers and /api/v1/search failed${error ? `: ${error}` : ""}). ${fix}`;
}

/**
 * Live upstream credit usage for providers whose upstream exposes a usage API
 * (e.g. Firecrawl /v2/team/credit-usage). OmniRoute surfaces it per connection
 * via GET /api/usage/<connectionId> — the SAME source the dashboard's
 * provider-quota meters read. TTL-cached 120 s to avoid hammering upstream
 * usage endpoints.
 */
export interface UpstreamUsage {
  used: number;
  total: number;
  remaining: unknown;
  pctRemaining: unknown;
  resetAt: unknown;
  plan: unknown;
}

const upstreamCache = { ts: 0, byProvider: {} as Record<string, UpstreamUsage> };

async function upstreamUsage(values: OmnirouteValues): Promise<Record<string, UpstreamUsage>> {
  const now = Date.now() / 1000;
  if (now - upstreamCache.ts < 120 && Object.keys(upstreamCache.byProvider).length > 0) {
    return upstreamCache.byProvider;
  }
  try {
    const data = await gatewayGet(values, "/api/providers", 10);
    const connections = (data.connections ?? []) as Array<Record<string, any>>;
    const out: Record<string, UpstreamUsage> = {};
    for (const connection of connections) {
      const provider = connection.provider;
      if (!provider) continue;
      const connectionId = connection.id;
      if (!connectionId) continue;
      try {
        const usage = await gatewayGet(
          values,
          `/api/usage/${encodeURIComponent(connectionId)}`,
          15,
        );
        const monthly = usage?.quotas?.monthly;
        if (
          monthly &&
          typeof monthly.used === "number" &&
          typeof monthly.total === "number"
        ) {
          const previous = out[provider];
          // Keep the entry closest to its cap when a provider has several connections.
          if (previous === undefined || monthly.used > previous.used) {
            out[provider] = {
              used: monthly.used,
              total: monthly.total,
              remaining: monthly.remaining,
              pctRemaining: monthly.remainingPercentage,
              resetAt: monthly.resetAt,
              plan: usage.plan,
            };
          }
        }
      } catch {
        // Provider has no upstream usage API (most) — skip silently.
      }
    }
    upstreamCache.ts = now;
    upstreamCache.byProvider = out;
    return out;
  } catch {
    return upstreamCache.byProvider;
  }
}

/** Order providers according to the balance mode (Python `_ordered` port). */
async function ordered(
  kind: "search" | "fetch",
  providers: string[],
  mode: string,
): Promise<string[]> {
  if (mode === "priority" || providers.length <= 1) return providers;
  if (mode === "round_robin") {
    const index = rrPointer[kind] % providers.length;
    rrPointer[kind] = (index + 1) % providers.length;
    return [...providers.slice(index), ...providers.slice(0, index)];
  }
  // least_used: local + remote counts, ties keep listed order
  const remote =
    kind === "search" && ACTIVE_VALUES !== null ? await analyticsCounts(ACTIVE_VALUES) : {};
  const counts = localCounts[kind];
  return providers
    .map((provider, index) => ({
      provider,
      index,
      used: (counts.get(provider) ?? 0) + (remote[provider] ?? 0),
    }))
    .sort((a, b) => a.used - b.used || a.index - b.index)
    .map((entry) => entry.provider);
}

function bump(kind: "search" | "fetch", provider: string): void {
  const counts = localCounts[kind];
  counts.set(provider, (counts.get(provider) ?? 0) + 1);
}

/* ------------------------------------- SearXNG-compatible direct path (Degoog) */

async function directFetch(url: string, timeoutSeconds: number): Promise<any> {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: timeoutSignal(timeoutSeconds),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${text.slice(0, 160)}`);
  }
  return text.length > 0 ? JSON.parse(text) : {};
}

const SEARXNG_SHORT_ALIASES: Record<string, string> = {
  bing: "bing-engine",
  brave: "brave-engine",
  duckduckgo: "duckduckgo-engine",
  ddg: "duckduckgo-engine",
  "google-cse": "google-cse-engine",
  google: "google-cse-engine",
  reddit: "reddit-engine",
  startpage: "startpage-engine",
  ecosia: "ecosia-engine",
  hackernews: "hacker-news-engine",
  hn: "hacker-news-engine",
  lemmy: "lemmy-engine",
  internetarchive: "internet-archive-engine",
};

async function searxngResolveEngines(
  values: OmnirouteValues,
): Promise<{ catalog: Record<string, string>; error: string }> {
  const base = values.searxngDirectUrl.trim().replace(/\/+$/u, "");
  let root = base;
  if (base.endsWith("/api/search")) root = base.slice(0, -"/api/search".length);
  else if (base.endsWith("/search")) root = base.slice(0, -"/search".length);
  try {
    const data = await directFetch(`${root}/api/extensions?type=engine`, 8);
    const items = Array.isArray(data) ? data : (data.engines ?? data.extensions ?? []);
    const catalog: Record<string, string> = {};
    for (const raw of items as Array<Record<string, any>>) {
      const item = raw || {};
      const engineId = String(item.id ?? "").trim();
      if (!engineId) continue;
      let shortName = engineId;
      for (const prefix of ["degoog-org-official-extensions-"]) {
        if (shortName.startsWith(prefix)) shortName = shortName.slice(prefix.length);
      }
      if (shortName.endsWith("-engine")) shortName = shortName.slice(0, -"-engine".length);
      catalog[shortName.toLowerCase()] = engineId;
    }
    return { catalog, error: "" };
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    return { catalog: {}, error: `${name}: ${message}` };
  }
}

async function searxngDirect(
  values: OmnirouteValues,
  query: string,
  maxResults: number,
): Promise<{ results: SearchRow[]; info: string }> {
  const base = values.searxngDirectUrl.trim().replace(/\/+$/u, "");
  if (!base) return { results: [], info: "searxngDirectUrl not set" };
  const { catalog } = await searxngResolveEngines(values);
  const params = new URLSearchParams({ q: query.slice(0, 500), format: "json" });
  const want = values.searxngEngines
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  if (Object.keys(catalog).length > 0) {
    const allowedIds = new Set<string>();
    for (const shortName of want) {
      const full =
        catalog[shortName] ??
        SEARXNG_SHORT_ALIASES[shortName] ??
        Object.entries(catalog).find(([key]) => key.includes(shortName))?.[1];
      if (full) allowedIds.add(full);
    }
    for (const full of Object.values(catalog)) {
      params.set(full, allowedIds.has(full) ? "true" : "false");
    }
  }
  const url = `${base}${base.includes("?") ? "&" : "?"}${params.toString()}`;
  try {
    const data = await directFetch(url, Math.max(5, values.searxngTimeoutSeconds));
    const results: SearchRow[] = [];
    for (const result of (data.results ?? []).slice(0, maxResults) as Array<Record<string, any>>) {
      const parsedUrl =
        Array.isArray(result.parsed_url) && result.parsed_url.length > 0
          ? String(result.parsed_url[0])
          : "";
      results.push({
        title: String(result.title ?? ""),
        url: String(result.url ?? parsedUrl ?? ""),
        snippet: String(result.content ?? result.snippet ?? "").slice(0, 300),
        position: results.length + 1,
      });
    }
    const unresponsive = data.unresponsive_engines ?? [];
    const warning =
      unresponsive.length > 0 ? ` (slow engines skipped: ${JSON.stringify(unresponsive)})` : "";
    return {
      results,
      info: `direct:${base.split("//")[1]?.split("/")[0] ?? base}${warning}`,
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : "Error";
    const message = error instanceof Error ? error.message : String(error);
    return { results: [], info: `${name}: ${message}` };
  }
}

/* ------------------------------------------------- shared rendering + parsing */

interface SearchRow {
  title: string;
  url: string;
  snippet: string;
  position: number;
}

function renderSearchRows(query: string, provider: string, rows: SearchRow[]): string {
  const lines = [`Web results for **${query}** — provider: \`${provider}\`\n`];
  for (const row of rows) {
    const title = (row.title || "(untitled)").trim();
    const url = row.url || "";
    const snippet = (row.snippet || "").trim();
    lines.push(`${row.position}. **[${title}](${url})**`);
    if (snippet) lines.push(`   > ${snippet}`);
    lines.push("");
  }
  return lines.join("\n");
}

function parseIntArg(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(parsed)));
}

function normalizeTimeRange(value: unknown): string {
  const range = String(value ?? "")
    .trim()
    .toLowerCase();
  return ["hour", "day", "week", "month", "year"].includes(range) ? range : "";
}

export type TimeRange = "hour" | "day" | "week" | "month" | "year";
export type FetchFormat = "markdown" | "html" | "links" | "screenshot";

export interface SearchArgs {
  query: string;
  maxResults?: number;
  provider?: string;
  timeRange?: TimeRange;
}

export interface FetchArgs {
  url: string;
  provider?: string;
  format?: FetchFormat;
}

export interface FetchFullArgs extends FetchArgs {
  offset?: number;
}

export interface RankArgs {
  query: string;
  documents: string[];
  topN?: number;
  model?: string;
}

/* ------------------------------------------------------------------ tool bodies */

export async function searchWeb(values: OmnirouteValues, args: SearchArgs): Promise<string> {
  const query = String(args.query ?? "").trim();
  if (!query) return "Error: empty query.";
  const maxResults = parseIntArg(args.maxResults, 5, 1, 10);
  const timeRange = normalizeTimeRange(args.timeRange);
  const explicit = String(args.provider ?? "").trim();

  const keyed = parseCsv(values.keyedSearchProviders);
  const free = parseCsv(values.freeFallbackProviders);
  const forced = explicit
    ? [explicit]
    : values.defaultProvider.trim()
      ? [values.defaultProvider.trim()]
      : [];
  const orderedKeyed = await ordered("search", keyed, values.balanceSearch);
  let chain = dedupe([...forced, ...orderedKeyed, ...free]);

  // searxng-direct: FIRST when explicitly requested or set as default
  // provider; otherwise appended as last-resort fallback.
  const directFirst =
    values.searxngDirectUrl.trim().length > 0 &&
    (explicit === "searxng-direct" ||
      (explicit === "" && values.defaultProvider.trim() === "searxng-direct"));
  chain = chain.filter((provider) => provider !== "searxng-direct");
  if (directFirst) chain = ["searxng-direct", ...chain];
  else if (explicit === "" && values.searxngDirectUrl.trim().length > 0) {
    chain = [...chain, "searxng-direct"];
  }

  const errors: string[] = [];
  for (const attempt of chain) {
    const label = attempt || "auto";
    if (attempt === "searxng-direct") {
      const { results, info } = await searxngDirect(values, query, maxResults);
      if (results.length > 0) {
        return renderSearchRows(query, `searxng-direct (${info})`, results);
      }
      errors.push(`searxng-direct: ${info} — falling back`);
      continue;
    }
    if (attempt !== "" && !KNOWN_SEARCH_PROVIDERS.includes(attempt)) {
      errors.push(`${label}: unknown provider id`);
      continue;
    }
    const payload: Record<string, unknown> = {
      query: query.slice(0, 500),
      max_results: maxResults,
    };
    if (attempt) payload.provider = attempt;
    if (timeRange) payload.time_range = timeRange;
    try {
      const data = await gatewayPost(values, "/v1/search", payload);
      const results = (data.results ?? []) as SearchRow[];
      if (results.length === 0) {
        errors.push(`${label}: 0 results`);
        continue;
      }
      const served = data.provider ?? label;
      bump("search", served);
      return renderSearchRows(query, served, results);
    } catch (error) {
      errors.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return `All search attempts failed.\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

export async function fetchPage(values: OmnirouteValues, args: FetchArgs): Promise<string> {
  const url = String(args.url ?? "").trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return "Error: url must start with http:// or https://";
  }
  const formatRaw = String(args.format ?? "markdown");
  const format = ["markdown", "html", "links", "screenshot"].includes(formatRaw)
    ? formatRaw
    : "markdown";
  const provider = String(args.provider ?? "").trim();

  const orderedProviders = await ordered("fetch", parseCsv(values.fetchProviders), values.balanceFetch);
  const chain = dedupe([provider, ...orderedProviders]);
  const errors: string[] = [];
  for (const attempt of chain) {
    try {
      const data = await gatewayPost(
        values,
        "/v1/web/fetch",
        { url, format, provider: attempt },
        Math.max(values.timeoutSeconds, 45),
      );
      const content = (data.content ?? "").trim();
      if (!content) {
        errors.push(`${attempt}: empty content`);
        continue;
      }
      const served = data.provider ?? attempt;
      bump("fetch", served);
      const limit = Math.max(500, values.maxContentChars);
      const truncated = content.length > limit;
      const header = `Fetched **${url}** — provider: \`${served}\`${truncated ? " _(truncated)_" : ""}`;
      return `${header}\n\n${content.slice(0, limit)}`;
    } catch (error) {
      errors.push(`${attempt}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return `All fetch providers failed.\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

// The complete page is cached per URL for subsequent pages. The DSH plugin
// hung the Map off the function; a module-level Map is the same for a
// long-lived subprocess.
const pageCache = new Map<string, { content: string; provider: string }>();

export async function fetchFull(values: OmnirouteValues, args: FetchFullArgs): Promise<string> {
  const url = String(args.url ?? "").trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    return "Error: url must start with http:// or https://";
  }
  const formatRaw = String(args.format ?? "markdown");
  const format = ["markdown", "html", "links", "screenshot"].includes(formatRaw)
    ? formatRaw
    : "markdown";
  const provider = String(args.provider ?? "").trim();
  const offset = Math.max(0, parseIntArg(args.offset, 0, 0, Number.MAX_SAFE_INTEGER));
  const CHUNK = 1800;

  let content: string | null = null;
  let served = "";
  const cached = pageCache.get(url);
  if (cached && offset > 0) {
    content = cached.content;
    served = cached.provider;
  }
  if (content === null) {
    const orderedProviders = await ordered(
      "fetch",
      parseCsv(values.fetchProviders),
      values.balanceFetch,
    );
    const chain = dedupe([provider, ...orderedProviders]);
    const errors: string[] = [];
    for (const attempt of chain) {
      try {
        const data = await gatewayPost(
          values,
          "/v1/web/fetch",
          { url, format, provider: attempt },
          Math.max(values.timeoutSeconds, 45),
        );
        const fetched = (data.content ?? "").trim();
        if (!fetched) {
          errors.push(`${attempt}: empty content`);
          continue;
        }
        served = data.provider ?? attempt;
        bump("fetch", served);
        content = fetched;
        pageCache.set(url, { content: fetched, provider: served });
        break;
      } catch (error) {
        errors.push(`${attempt}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (content === null) {
      return `All fetch providers failed.\n${errors.map((error) => `- ${error}`).join("\n")}`;
    }
  }

  const total = content.length;
  const partSlice = content.slice(offset, offset + CHUNK);
  const endOffset = offset + partSlice.length;
  const partNo = Math.floor(offset / CHUNK) + 1;
  const totalParts = Math.max(1, Math.ceil(total / CHUNK));
  const hasMore = endOffset < total;
  const nextHint = hasMore ? ` - next: fetch_full(url, offset=${endOffset})` : " - end of page";
  const head = `Full page ${url} - part ${partNo}/${totalParts} (chars ${offset}-${endOffset} of ${total})${nextHint} - provider: \`${served}\``;
  let tail = hasMore
    ? `\n\n[has_more: true - call fetch_full(url, offset=${endOffset}) for part ${partNo + 1}/${totalParts}]`
    : `\n\n[has_more: false - end of page; full ${total} chars delivered across ${totalParts} part(s)]`;
  if (total < 500) {
    tail += `\n[warning: only ${total} chars - this may be a block/error/cookie page rather than the real page. Retry with provider='jina-reader' or 'tavily-search' or 'tinyfish', or use an alternate URL (mirror, /raw source, or a reader proxy).]`;
  }
  return `${head}\n\n${partSlice}${tail}`;
}

export async function rerankDocuments(values: OmnirouteValues, args: RankArgs): Promise<string> {
  const query = String(args.query ?? "").trim();
  const documents = Array.isArray(args.documents)
    ? args.documents.map((document) => String(document)).filter((document) => document.trim().length > 0)
    : [];
  if (documents.length === 0 || !query) {
    return "Error: query and at least one document are required.";
  }
  const topN = Math.max(1, Math.min(documents.length, parseIntArg(args.topN, 5, 1, documents.length)));
  const modelArg = String(args.model ?? "").trim();
  const models = modelArg ? [modelArg] : parseCsv(values.rerankModels);

  const errors: string[] = [];
  for (const model of models) {
    try {
      const data = await gatewayPost(
        values,
        "/v1/rerank",
        {
          model,
          query: query.slice(0, 500),
          documents,
          top_n: topN,
          return_documents: false,
        },
        Math.max(values.timeoutSeconds, 40),
      );
      const results = (data.results ?? []) as Array<Record<string, any>>;
      if (results.length === 0) {
        errors.push(`${model}: 0 results`);
        continue;
      }
      const lines = [
        `Re-ranked by \`${model}\` — query: **${query}**\n`,
        "| rank | score | document |",
        "|---|---|---|",
      ];
      for (const [index, result] of results.slice(0, topN).entries()) {
        const documentIndex = result.index;
        let document =
          typeof documentIndex === "number" && documentIndex >= 0 && documentIndex < documents.length
            ? documents[documentIndex]
            : String(result.document ?? "");
        const score = result.relevance_score ?? result.score ?? "";
        document = document.replaceAll("|", "\\|").slice(0, 220);
        lines.push(`| ${index + 1} | ${score} | ${document} |`);
      }
      return lines.join("\n");
    } catch (error) {
      errors.push(`${model}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return `All rerank models failed (each needs its own API key in OmniRoute).\n${errors.map((error) => `- ${error}`).join("\n")}`;
}

export async function semanticRank(values: OmnirouteValues, args: RankArgs): Promise<string> {
  const query = String(args.query ?? "").trim();
  const documents = Array.isArray(args.documents)
    ? args.documents
        .map((document) => String(document).slice(0, 8000))
        .filter((document) => document.trim().length > 0)
    : [];
  if (documents.length === 0 || !query) {
    return "Error: query and at least one document are required.";
  }
  const topN = Math.max(1, Math.min(documents.length, parseIntArg(args.topN, 5, 1, documents.length)));
  const model = String(args.model ?? "").trim() || values.embeddingModel.trim();

  try {
    const data = await gatewayPost(values, "/v1/embeddings", { model, input: [query, ...documents] });
    const items = [...((data.data ?? []) as Array<Record<string, any>>)].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0),
    );
    const vectors = items.map((item) => item.embedding);
    if (vectors.length < documents.length + 1 || vectors.some((vector) => vector === null || vector === undefined)) {
      return `Error: incomplete embedding response (${vectors.length} vectors).`;
    }
    const queryVector = vectors[0];
    let queryNorm = 0;
    for (const value of queryVector) queryNorm += value * value;
    queryNorm = Math.sqrt(queryNorm) || 1;
    const scored: Array<{ score: number; idx: number }> = [];
    for (const [index, vector] of vectors.slice(1).entries()) {
      let dot = 0;
      let vectorNorm = 0;
      for (let k = 0; k < queryVector.length; k += 1) {
        dot += queryVector[k] * vector[k];
        vectorNorm += vector[k] * vector[k];
      }
      vectorNorm = Math.sqrt(vectorNorm) || 1;
      scored.push({ score: dot / (queryNorm * vectorNorm), idx: index });
    }
    scored.sort((a, b) => b.score - a.score);
    const lines = [
      `Semantically ranked by \`${model}\` — query: **${query}**\n`,
      "| rank | similarity | document |",
      "|---|---|---|",
    ];
    for (const [rank, { score, idx }] of scored.slice(0, topN).entries()) {
      const document = documents[idx]
        .replaceAll("|", "\\|")
        .replaceAll("\n", " ")
        .slice(0, 220);
      lines.push(`| ${rank + 1} | ${score.toFixed(4)} | ${document} |`);
    }
    return lines.join("\n");
  } catch (error) {
    return `Embedding failed (${model}): ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function checkQuota(values: OmnirouteValues): Promise<string> {
  // Search usage is EXACT: every /v1/search call is logged server-side to
  // call_logs and surfaced by /api/v1/search/analytics as byProvider counts.
  const counts = await analyticsCounts(values, true);
  // Caps are EXACT: /api/search/providers publishes the live registry's
  // freeMonthlyQuota for both search and fetch providers. That route needs a
  // manage/admin-scoped key; without one the catalog degrades to the public
  // /api/v1/search list and caps come from the user's monthlyLimits map.
  const { catalog, source, error } = await providerCatalog(values);
  // Upstream credit usage (exact where the provider exposes an API, e.g.
  // Firecrawl): read per connection through /api/usage/<connectionId>. Also
  // management-plane, so it stays empty without a manage-scoped key.
  const liveUsage = await upstreamUsage(values);
  const fallbackLimits = parseLimits(values);
  const keyed = parseCsv(values.keyedSearchProviders);
  const free = parseCsv(values.freeFallbackProviders);

  // Search table: exact usage vs exact caps.
  const lines = [
    "### Search quota — exact (OmniRoute call_logs vs registry caps)\n",
    "| provider | used (exact) | monthly cap | used | status | note |",
    "|---|---|---|---|---|---|",
  ];
  const warnings: string[] = [];
  // `cap` stays undefined when the degraded public catalog knows no cap and
  // the user's monthlyLimits has no entry; a missing cap must not read as 0.
  const capOf = new Map<string, number | undefined>();
  const statusOf = new Map<string, string>();
  for (const provider of catalog) {
    if (provider.kind === "search") {
      capOf.set(provider.id, provider.cap);
      statusOf.set(provider.id, provider.status);
    }
  }
  const searchProviders = dedupe([...keyed, ...free, ...capOf.keys(), ...Object.keys(counts).sort()]);
  for (const provider of searchProviders) {
    const used = (localCounts.search.get(provider) ?? 0) + (counts[provider] ?? 0);
    const cap = capOf.has(provider) ? capOf.get(provider) : fallbackLimits[provider];
    const status = statusOf.get(provider);
    const unlimited = cap !== undefined && cap >= 999000;
    const percent = cap ? `${((used / cap) * 100).toFixed(0)}%` : "—";
    const upstream = liveUsage[provider];
    // A provider with an upstream credit API (firecrawl) shares ONE credit
    // pool across its search and fetch rows — surface the exact upstream
    // number so the note cannot contradict the fetch table.
    let note = "";
    if (upstream) {
      const upstreamPercent =
        upstream.total > 0 ? `${((upstream.used / upstream.total) * 100).toFixed(0)}%` : "—";
      if (upstream.used >= upstream.total) {
        note = `🛑 upstream credits exhausted (${upstream.used}/${upstream.total})`;
        warnings.push(provider);
      } else if (upstream.used >= upstream.total * 0.8) {
        note = `⚠️ upstream ${upstreamPercent} used (${upstream.used}/${upstream.total})`;
        warnings.push(provider);
      } else {
        note = `upstream credits: ${upstream.used}/${upstream.total} (shared search+fetch)`;
      }
    } else if (cap !== undefined && !unlimited) {
      if (used >= cap) {
        note = "🛑 cap reached";
        warnings.push(provider);
      } else if (used >= cap * 0.8) {
        note = "⚠️ near cap";
        warnings.push(provider);
      }
    } else if (unlimited) {
      note = "∞ unlimited (self-hosted)";
    } else if (free.includes(provider)) {
      note = "free fallback";
    } else if (status === "missing") {
      note = "no key configured";
    }
    // Degraded catalog: no cap is published and the user configured none, so
    // say so instead of leaving a bare dash that reads as "no limit".
    if (note === "" && cap === undefined) {
      note = source === "management" ? "" : "cap unknown — add it to monthlyLimits";
    }
    const capCell = cap === undefined ? "—" : unlimited ? "∞" : cap;
    lines.push(
      `| \`${provider}\` | ${used} | ${capCell} | ${percent} | ${status ?? "—"} | ${note} |`,
    );
  }

  // Fetch table: exact caps from the registry; usage is NOT logged
  // server-side for /v1/web/fetch, but providers whose upstream exposes a
  // credit API (e.g. Firecrawl) surface EXACT live usage via the same
  // /api/usage/<connectionId> endpoint the dashboard meters read.
  const fetchRows = catalog.filter((provider) => provider.kind === "fetch");
  if (fetchRows.length > 0) {
    lines.push(
      "",
      "### Fetch pool — caps exact; usage exact where the upstream exposes it\n",
      "| provider | monthly cap (exact) | used (upstream) | used | status | note |",
      "|---|---|---|---|---|---|",
    );
    let upstreamCount = 0;
    for (const provider of fetchRows) {
      const capKnown = typeof provider.cap === "number";
      const unlimited = capKnown && (provider.cap as number) >= 999000;
      const noCap = capKnown && provider.cap === 0;
      const capCell = !capKnown ? "—" : unlimited ? "∞" : noCap ? "—" : provider.cap;
      const upstream = liveUsage[provider.id];
      if (upstream) {
        upstreamCount += 1;
        const percent =
          upstream.total > 0 ? `${((upstream.used / upstream.total) * 100).toFixed(0)}%` : "—";
        let note = `${percent} used`;
        if (upstream.used >= upstream.total) note = "🛑 cap reached";
        else if (upstream.used >= upstream.total * 0.8) {
          note = "⚠️ near cap";
          warnings.push(provider.id);
        }
        lines.push(
          `| \`${provider.id}\` | ${capCell} | ${upstream.used}/${upstream.total} | ${percent} | ${provider.status} | ${note} |`,
        );
      } else {
        let note = "";
        if (unlimited) note = "∞ unlimited";
        else if (noCap) note = "no free tier (pay per use)";
        else if (!capKnown) note = "cap unknown — degraded catalog (no manage-scoped key)";
        else note = "upstream exposes no usage API — usage estimated";
        lines.push(
          `| \`${provider.id}\` | ${capCell} | — | — | ${provider.status} | ${note} |`,
        );
      }
    }
    if (upstreamCount < fetchRows.length) {
      lines.push(
        "- Fetch calls are not logged server-side by OmniRoute (`/v1/web/fetch` writes no call_logs rows); providers without an upstream usage API show no used count.",
      );
    }
    lines.push(
      "- Tavily fetches draw from the SAME Tavily monthly credits as its searches (see the search table for the shared total).",
    );
  }

  const next =
    keyed.length > 0 ? (await ordered("search", keyed, values.balanceSearch))[0] : "(none)";
  const learned = await quotaStatus(values);
  lines.push(
    "",
    `- Balancing mode: \`${values.balanceSearch}\` — next keyed provider in rotation: \`${next}\``,
    "- Fallbacks after keyed providers: " + free.map((provider) => `\`${provider}\``).join(", "),
  );
  const known = Object.entries(learned)
    .filter(([, entry]) => typeof entry.pct === "number" && entry.pct < 100)
    .map(([provider, entry]) => `\`${provider}\` ${(entry.pct as number).toFixed(0)}% left`);
  if (known.length > 0) {
    lines.push("- Learned limits (OmniRoute-observed after a 429/402): " + known.join(", "));
  }
  if (warnings.length > 0) {
    lines.push(
      `- ⚠️ Approaching/at cap: ${warnings.map((provider) => `\`${provider}\``).join(", ")} — consider adding another keyed provider or relying on free fallbacks.`,
    );
  }
  lines.push(
    "- Search counts reflect OmniRoute call-log retention, not exactly the calendar month.",
    "- /v1/rerank and /v1/embeddings have no server-side accounting at all.",
  );
  const note = catalogNote(values, source, error);
  if (note) lines.push("", note);
  return lines.join("\n");
}
