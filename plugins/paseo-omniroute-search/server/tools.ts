/**
 * The six model tools. Each `execute` reads the host settings document at
 * invocation time, exactly where the DSH plugin resolved its live config on
 * every call — a card save applies on the next call, with no restart.
 */

import { defineAgentTool } from "@getpaseo/plugin/server";
import type { AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";

import type { OmnirouteValues } from "../shared/settings";
import {
  checkQuota,
  fetchFull,
  fetchPage,
  rerankDocuments,
  searchWeb,
  semanticRank,
  withSettings,
} from "./omniroute";

const FETCH_FORMATS = ["markdown", "html", "links", "screenshot"] as const;
const TIME_RANGES = ["hour", "day", "week", "month", "year"] as const;

export function createOmnirouteTools(
  readValues: () => Promise<OmnirouteValues>,
): AgentToolDefinition[] {
  const tool = <Input extends z.ZodType>(spec: {
    name: string;
    description: string;
    input: Input;
    run: (values: OmnirouteValues, input: z.output<Input>) => string | Promise<string>;
  }): AgentToolDefinition =>
    defineAgentTool({
      name: spec.name,
      description: spec.description,
      input: spec.input,
      async execute(input) {
        const values = await readValues();
        return { text: await withSettings(values, () => spec.run(values, input)) };
      },
    });

  const searchWebTool = tool({
    name: "omniroute_search_web",
    description:
      "Search the web via the local OmniRoute gateway. Usage across quota-limited providers is balanced " +
      "automatically (round_robin/least_used/priority over the keyed free-tier providers), with unlimited " +
      "free providers as fallback, and a direct SearXNG-compatible path as last resort. Prefer this over " +
      "built-in web search when the user asks for provider-balanced or quota-aware searching.",
    input: z.object({
      query: z
        .string()
        .describe("What to search for — question or keywords (max ~500 chars)."),
      maxResults: z.number().int().optional().describe("Number of results (1-10)."),
      provider: z
        .string()
        .optional()
        .describe(
          "Optional explicit provider id to force first. Valid: serper-search, perplexity-search, exa-search, " +
            "tavily-search, firecrawl, google-pse-search, linkup-search, ollama-search, searchapi-search, " +
            "youcom-search, searxng-search, zai-search, duckduckgo-free, searxng-direct.",
        ),
      timeRange: z.enum(TIME_RANGES).optional().describe("Freshness filter."),
    }),
    run: searchWeb,
  });

  const fetchPageTool = tool({
    name: "omniroute_fetch_page",
    description:
      "Fetch a web page through the local OmniRoute gateway /v1/web/fetch with balanced provider usage " +
      "(firecrawl, jina-reader, tavily-search, tinyfish). Returns markdown (default), html, links, or a " +
      "screenshot descriptor. Content is truncated to the configured limit — use omniroute_fetch_full for " +
      "paged complete reads.",
    input: z.object({
      url: z.string().describe("The http(s) URL to fetch."),
      provider: z
        .string()
        .optional()
        .describe("Optional explicit fetch provider id. Empty = balanced."),
      format: z.enum(FETCH_FORMATS).optional().describe("Content format."),
    }),
    run: fetchPage,
  });

  const fetchFullTool = tool({
    name: "omniroute_fetch_full",
    description:
      "Fetch a web page COMPLETELY through the local OmniRoute gateway, paged: keep calling with the next " +
      "offset until has_more is false so no text is lost to size caps. The complete page is cached per URL " +
      "for subsequent pages.",
    input: z.object({
      url: z.string().describe("The http(s) URL to fetch."),
      provider: z
        .string()
        .optional()
        .describe("Optional explicit fetch provider id. Empty = balanced."),
      format: z.enum(FETCH_FORMATS).optional().describe("Content format."),
      offset: z
        .number()
        .int()
        .optional()
        .describe("Character offset from the previous call for the next page."),
    }),
    run: fetchFull,
  });

  const rerankDocumentsTool = tool({
    name: "omniroute_rerank_documents",
    description:
      "Re-rank documents against a query by true semantic relevance via the local OmniRoute gateway " +
      "/v1/rerank (Cohere-format). Use to reorder search results or retrieved chunks before answering, " +
      "especially for more than five candidates.",
    input: z.object({
      query: z.string().describe("The query to rank against."),
      documents: z.array(z.string()).describe("Document strings to re-rank."),
      topN: z.number().int().optional().describe("How many top documents to return."),
      model: z
        .string()
        .optional()
        .describe(
          "Optional rerank model as provider/model (e.g. cohere/rerank-v4.0-fast). Empty = configured order.",
        ),
    }),
    run: rerankDocuments,
  });

  const semanticRankTool = tool({
    name: "omniroute_semantic_rank",
    description:
      "Rank documents against a query by embedding cosine similarity via the local OmniRoute gateway " +
      "/v1/embeddings (Jina models). Cheaper pre-pass than omniroute_rerank_documents; combine by " +
      "embedding-filtering many, then reranking the shortlist.",
    input: z.object({
      query: z.string().describe("The query to rank against."),
      documents: z.array(z.string()).describe("Document strings to rank."),
      topN: z.number().int().optional().describe("How many top documents to return."),
      model: z
        .string()
        .optional()
        .describe("Optional embedding model id. Defaults to the configured model."),
    }),
    run: semanticRank,
  });

  const checkQuotaTool = tool({
    name: "omniroute_check_quota",
    description:
      "Show per-provider search usage from the local OmniRoute analytics vs the configured free-tier " +
      "monthly caps, the balancing mode, the next provider in rotation, and OmniRoute-learned rate limits. " +
      "Use before heavy searching sessions or when the user asks about quota.",
    input: z.object({}),
    run: (values) => checkQuota(values),
  });

  return [
    searchWebTool,
    fetchPageTool,
    fetchFullTool,
    rerankDocumentsTool,
    semanticRankTool,
    checkQuotaTool,
  ];
}
