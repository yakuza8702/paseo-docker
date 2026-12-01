# paseo-omniroute-search

OmniRoute Web Search for Paseo: six model tools over an OmniRoute gateway, plus
the same settings card the DSH plugin `dsh-omniroute-search` 1.2.3 shipped —
provider-balanced search, paged page fetch, Cohere-format rerank, embedding
ranking and a quota report — with the same defaults, the same field groups and
the same three card buttons.

The daemon loads this plugin from `/opt/paseo-plugins/paseo-omniroute-search/`.

## What maps to what

| DSH plugin | Paseo plugin |
|---|---|
| `defineTool` × 6 registered on `ctx.tools` | six `defineAgentTool`s attached in `agent.open.before` |
| entry config + `settings.register` / `resolveCurrent()` | one host settings document, read before **every** tool call and button press |
| `GET /dsh-omniroute-search/quota` | `omniroute.quota` RPC (`useRpc`) |
| `GET /dsh-omniroute-search/providers` | `omniroute.providers` RPC (`useRpc`) |
| `settings.plugins.tab` + `plugins.row.config` card | `client.addSettingsScreen` on the plugin's Settings row |
| React DOM card | React Native card (Paseo theme tokens, `layout.compact`) |

No other contribution was added. There is no sidebar item, screen, panel,
Command Center item, slash command, header button or composer control.

## The six tools

Names and bodies are unchanged from the oracle:

| tool | behavior |
|---|---|
| `omniroute_search_web` | chain = forced default/provider → balanced keyed search providers → free fallbacks → direct SearXNG-compatible path; `round_robin` / `least_used` / `priority`; time range; result markdown |
| `omniroute_fetch_page` | `POST /v1/web/fetch` over the balanced fetch pool; markdown/html/links/screenshot; truncates to `maxContentChars` |
| `omniroute_fetch_full` | paged fetch (1800-char chunks) with a per-URL cache and `has_more` hints |
| `omniroute_rerank_documents` | Cohere-format `POST /v1/rerank`, first configured model that answers, markdown table |
| `omniroute_semantic_rank` | `POST /v1/embeddings`, cosine ranking, markdown table |
| `omniroute_check_quota` | exact analytics usage vs registry caps, upstream credit meters, next provider in rotation and learned limits |

The two-plane catalog behavior is preserved: `/api/search/providers` is preferred
and the public `/api/v1/search` list is the fallback, with the fetch pool rebuilt
from `fetchProviders`, caps from `monthlyLimits`, and the same degradation note
naming the cause and the fix. The catalog cache is keyed on `url|keyed/anon`, so
pasting a manage-scoped key takes effect on the next call.

## Settings

`shared/settings.ts` defines the host document `omniroute` (version 1). Its
defaults are the DSH plugin's **effective** defaults — the `DEFAULTS` map that
every resolved call used — not the slightly different values declared on the DSH
`Config` schema. In particular `monthlyLimits` keeps the effective shorter map
(`serper-search`, `exa-search`, `tavily-search`); the schema-only `firecrawl` and
`jina-reader` entries were never applied and are not resurrected here.

| field | default |
|---|---|
| `omnirouteUrl` | `https://omniroute.lc.dfm.homes` |
| `apiKey` | `""` |
| `timeoutSeconds` | `25` |
| `defaultProvider` | `""` |
| `balanceSearch` | `round_robin` |
| `keyedSearchProviders` | `serper-search,exa-search,tavily-search` |
| `freeFallbackProviders` | `duckduckgo-free,ollama-search` |
| `searxngDirectUrl` | `http://degoog:4444/api/search` |
| `searxngEngines` | `bing,brave,duckduckgo,google-cse,reddit` |
| `searxngTimeoutSeconds` | `20` |
| `balanceFetch` | `round_robin` |
| `fetchProviders` | `firecrawl,jina-reader,tavily-search,tinyfish` |
| `rerankModels` | `jina-ai/jina-reranker-v3,cohere/rerank-v4.0-fast,together/Salesforce/Llama-Rank-V2` |
| `embeddingModel` | `jina/jina-embeddings-v5-text-small` |
| `monthlyLimits` | `{"serper-search":2500,"exa-search":1000,"tavily-search":1000}` |
| `analyticsTtlSeconds` | `20` |
| `maxContentChars` | `30000` |

`apiKey` is write-only in the card: a stored value is never rendered, the field
shows `(stored — leave blank to keep)`, and leaving it blank preserves the stored
key while the rest of the document is saved. The per-field `reset` clears it back
to the default (empty).

## The card

The settings screen preserves the oracle card:

- the same six groups, in order: **Gateway**, **Search balancing**, **Direct
  SearXNG path**, **Fetch pool**, **Rerank & embeddings**, **Quota view**;
- all 17 fields with the original labels and hint text, numeric validation, the
  `monthlyLimits` JSON-object check, the `overridden` badge and per-field
  `reset`;
- the collapsible header with the `unsaved` badge, and the `Discard` / `Save`
  footer with the same disabled and failure states;
- the three buttons — **Check quota**, **List search providers**, **List fetch
  providers** — with the same busy labels, error text, quota report rendering
  (headings, bullets, tables) and provider table columns (`Name`, `ID`, `Cap`,
  `Cost/query`, `Status`, optional `Types`/`Formats`).

Three adaptations are deliberate:

1. Paseo settings save a complete document, so a per-field `reset` writes that
   field's default rather than sending an `unset` op. The visible result is the
   same: the field falls back to its default.
2. `overridden` is derived by comparing the resolved value with the default,
   because Paseo's settings API exposes resolved values and a revision, not the
   user-layer keys. A field therefore reads as overridden exactly when it differs
   from its default.
3. The degradation note names the Paseo settings path **Settings → Plugins →
   OmniRoute Web Search** instead of the DSH path, so the fix instruction points
   at the surface the user is actually looking at.

## Verification done for this review

- `npm run typecheck` (TypeScript 5.9, `@getpaseo/plugin` 0.18.2, strict).
- Parity harness against the oracle source with a stubbed gateway:
  - all six tool outputs byte-identical for search (balanced and forced), empty
    query, fetch page, invalid URL, `fetch_full` paging, rerank, semantic rank and
    quota;
  - the quota report and provider catalog byte-identical for the RPCs vs the DSH
    routes, on both the full management catalog and the degraded public-catalog
    fallback (empty key and manage key);
  - all 17 effective defaults identical, and schema `parse({})` equals them.
- Client audit: no DOM globals, HTML elements, `className`, `onClick`, or
  `Platform.OS`-only paths; React Native primitives and Paseo theme colors only.
