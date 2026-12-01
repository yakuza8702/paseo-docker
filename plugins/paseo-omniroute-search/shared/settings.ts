/**
 * OmniRoute Web Search settings — the host settings document every tool and
 * both card buttons read at invocation time.
 *
 * This is the Paseo home of the DSH plugin's `Config` schema. The DEFAULTS
 * below are the DSH plugin's EFFECTIVE defaults (the `DEFAULTS` map its
 * `apply()` layered under the entry config), not the slightly different
 * defaults declared on its Config schema: the schema advertised two extra
 * `monthlyLimits` entries (firecrawl, jina-reader) that the effective map never
 * contained. The effective values are the ones every tool call actually used,
 * so they are the ones preserved here.
 */

import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_VALUES = {
  omnirouteUrl: "https://omniroute.lc.dfm.homes",
  apiKey: "",
  timeoutSeconds: 25,
  defaultProvider: "",
  balanceSearch: "round_robin",
  keyedSearchProviders: "serper-search,exa-search,tavily-search",
  freeFallbackProviders: "duckduckgo-free,ollama-search",
  searxngDirectUrl: "http://degoog:4444/api/search",
  searxngEngines: "bing,brave,duckduckgo,google-cse,reddit",
  searxngTimeoutSeconds: 20,
  balanceFetch: "round_robin",
  fetchProviders: "firecrawl,jina-reader,tavily-search,tinyfish",
  rerankModels:
    "jina-ai/jina-reranker-v3,cohere/rerank-v4.0-fast,together/Salesforce/Llama-Rank-V2",
  embeddingModel: "jina/jina-embeddings-v5-text-small",
  monthlyLimits: '{"serper-search":2500,"exa-search":1000,"tavily-search":1000}',
  analyticsTtlSeconds: 20,
  maxContentChars: 30000,
} as const;

export const omnirouteSettings = defineSettings({
  id: "omniroute",
  scope: "host",
  version: 1,
  schema: z.object({
    omnirouteUrl: z.string().default(DEFAULT_VALUES.omnirouteUrl),
    apiKey: z.string().default(DEFAULT_VALUES.apiKey),
    timeoutSeconds: z.number().int().min(2).max(300).default(DEFAULT_VALUES.timeoutSeconds),
    defaultProvider: z.string().default(DEFAULT_VALUES.defaultProvider),
    balanceSearch: z
      .enum(["round_robin", "least_used", "priority"])
      .default(DEFAULT_VALUES.balanceSearch),
    keyedSearchProviders: z.string().default(DEFAULT_VALUES.keyedSearchProviders),
    freeFallbackProviders: z.string().default(DEFAULT_VALUES.freeFallbackProviders),
    searxngDirectUrl: z.string().default(DEFAULT_VALUES.searxngDirectUrl),
    searxngEngines: z.string().default(DEFAULT_VALUES.searxngEngines),
    searxngTimeoutSeconds: z
      .number()
      .int()
      .min(2)
      .max(120)
      .default(DEFAULT_VALUES.searxngTimeoutSeconds),
    balanceFetch: z
      .enum(["round_robin", "least_used", "priority"])
      .default(DEFAULT_VALUES.balanceFetch),
    fetchProviders: z.string().default(DEFAULT_VALUES.fetchProviders),
    rerankModels: z.string().default(DEFAULT_VALUES.rerankModels),
    embeddingModel: z.string().default(DEFAULT_VALUES.embeddingModel),
    monthlyLimits: z.string().default(DEFAULT_VALUES.monthlyLimits),
    analyticsTtlSeconds: z
      .number()
      .int()
      .min(1)
      .max(600)
      .default(DEFAULT_VALUES.analyticsTtlSeconds),
    maxContentChars: z
      .number()
      .int()
      .min(500)
      .max(200000)
      .default(DEFAULT_VALUES.maxContentChars),
  }),
});

export type OmnirouteValues = z.infer<typeof omnirouteSettings.schema>;

export type FieldKey = keyof OmnirouteValues;

export interface FieldSpec {
  key: FieldKey;
  label: string;
  hint: string;
  numeric?: boolean;
  secret?: boolean;
}

export interface GroupSpec {
  label: string;
  fields: FieldSpec[];
}

/** The card's field groups, in the DSH card's order and wording. */
export const GROUPS: GroupSpec[] = [
  {
    label: "Gateway",
    fields: [
      {
        key: "omnirouteUrl",
        label: "OmniRoute URL",
        hint: "Base URL of the OmniRoute gateway reachable from the host.",
      },
      {
        key: "apiKey",
        label: "API key",
        hint:
          "Bearer key for OmniRoute. Search/fetch/rerank/embeddings work WITHOUT one. To also load the exact " +
          "provider caps and the live status/cost columns (GET /api/search/providers, GET /api/usage/*, " +
          "GET /api/providers), paste a key carrying the `manage` (or `admin`) scope — OmniRoute → Dashboard " +
          "→ API Keys. A plain client key is rejected with 401 AUTH_001 and the card degrades to the public " +
          "/api/v1/search list. Leave blank to keep the stored key.",
        secret: true,
      },
      {
        key: "timeoutSeconds",
        label: "Timeout (s)",
        hint: "Per-request timeout in seconds.",
        numeric: true,
      },
    ],
  },
  {
    label: "Search balancing",
    fields: [
      {
        key: "balanceSearch",
        label: "Search balancing",
        hint: "round_robin / least_used / priority.",
      },
      {
        key: "keyedSearchProviders",
        label: "Keyed search providers",
        hint: "Comma-separated quota-limited providers to balance across.",
      },
      {
        key: "freeFallbackProviders",
        label: "Free fallback providers",
        hint: "Unlimited/free providers tried after keyed ones fail.",
      },
      {
        key: "defaultProvider",
        label: "Default provider",
        hint: "Force this provider first on every search. Empty = balanced.",
      },
    ],
  },
  {
    label: "Direct SearXNG path",
    fields: [
      {
        key: "searxngDirectUrl",
        label: "SearXNG direct URL",
        hint: "Direct SearXNG-compatible endpoint (Degoog /api/search). Empty disables.",
      },
      {
        key: "searxngEngines",
        label: "Allowed engines",
        hint: "Engine short-names allowed for the direct path (comma-separated).",
      },
      {
        key: "searxngTimeoutSeconds",
        label: "SearXNG timeout (s)",
        hint: "Timeout for the direct SearXNG request.",
        numeric: true,
      },
    ],
  },
  {
    label: "Fetch pool",
    fields: [
      {
        key: "balanceFetch",
        label: "Fetch balancing",
        hint: "round_robin / least_used / priority over the fetch pool.",
      },
      {
        key: "fetchProviders",
        label: "Fetch providers",
        hint: "Comma-separated /v1/web/fetch providers to balance across.",
      },
      {
        key: "maxContentChars",
        label: "Max content chars",
        hint: "Truncate fetch_page content to this many chars.",
        numeric: true,
      },
    ],
  },
  {
    label: "Rerank & embeddings",
    fields: [
      {
        key: "rerankModels",
        label: "Rerank models",
        hint: "Comma-separated rerank models (provider/model) tried in order.",
      },
      {
        key: "embeddingModel",
        label: "Embedding model",
        hint: "Default embedding model for semantic_rank.",
      },
    ],
  },
  {
    label: "Quota view",
    fields: [
      {
        key: "monthlyLimits",
        label: "Monthly limits (JSON)",
        hint: "JSON map of provider -> free-tier queries per month.",
      },
      {
        key: "analyticsTtlSeconds",
        label: "Analytics TTL (s)",
        hint: "Seconds to cache the search analytics counts.",
        numeric: true,
      },
    ],
  },
];

export const NUMERIC_KEYS = new Set<FieldKey>(
  GROUPS.flatMap((group) => group.fields).filter((field) => field.numeric).map((field) => field.key),
);

export const SECRET_KEYS = new Set<FieldKey>(
  GROUPS.flatMap((group) => group.fields).filter((field) => field.secret).map((field) => field.key),
);

export function defaultValues(): OmnirouteValues {
  return { ...DEFAULT_VALUES };
}
