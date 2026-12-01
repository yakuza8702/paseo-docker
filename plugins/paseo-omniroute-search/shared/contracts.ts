/**
 * The two card buttons as plugin RPCs. The DSH plugin served them over
 * `GET /dsh-omniroute-search/quota` and `/providers`; Paseo plugins do not own
 * same-origin HTTP routes, so the same handlers are exposed as RPCs and called
 * with `useRpc`.
 */

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const providerCatalogEntry = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["search", "fetch"]),
  /** Undefined when neither the registry nor `monthlyLimits` knows a cap. */
  cap: z.number().optional(),
  costPerQuery: z.number(),
  status: z.string(),
  searchTypes: z.array(z.string()),
  fetchFormats: z.array(z.string()),
});

export type ProviderCatalogEntry = z.infer<typeof providerCatalogEntry>;

/** Same report text the `omniroute_check_quota` model tool returns. */
export const quotaRpc = defineRpc({
  name: "omniroute.quota",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    report: z.string(),
  }),
});

/**
 * The live search/fetch catalog behind "List search providers" and "List fetch
 * providers". `warning` carries the degraded-catalog note (empty when the
 * management catalog loaded with full fidelity).
 */
export const providersRpc = defineRpc({
  name: "omniroute.providers",
  input: z.object({}),
  output: z.object({
    ok: z.literal(true),
    catalog: z.array(providerCatalogEntry),
    source: z.enum(["management", "public", "none"]),
    warning: z.string(),
  }),
});
