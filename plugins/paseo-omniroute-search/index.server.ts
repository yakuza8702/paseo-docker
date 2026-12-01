/**
 * OmniRoute Web Search — Paseo plugin (server half).
 *
 * Port of the DSH plugin `dsh-omniroute-search` 1.2.3:
 *
 *   DSH `ctx.tools.register` + settings seam  ->  six `defineAgentTool`s, attached
 *                                                 in `agent.open.before`
 *   DSH `GET /dsh-omniroute-search/quota`     ->  `omniroute.quota` RPC
 *   DSH `GET /dsh-omniroute-search/providers` ->  `omniroute.providers` RPC
 *   DSH entry config / `resolveCurrent()`     ->  host settings document, read
 *                                                 at invocation
 *
 * Nothing else was added: no sidebar item, screen, panel, command or slash
 * command. The settings screen is the DSH card, and the six tools are the same
 * six tools.
 */

import type { PluginServerContext } from "@getpaseo/plugin/server";

import { providersRpc, quotaRpc } from "./shared/contracts";
import {
  defaultValues,
  omnirouteSettings,
  type OmnirouteValues,
} from "./shared/settings";
import { catalogNote, checkQuota, providerCatalog, withSettings } from "./server/omniroute";
import { createOmnirouteTools } from "./server/tools";

/**
 * The live settings document layered over the defaults. Reading it per
 * invocation is the Paseo equivalent of the DSH plugin's `resolveCurrent()`:
 * a card save is visible on the next tool call or button press, with no
 * restart and no re-registration.
 *
 * An invalid stored document falls back to the defaults, matching the DSH
 * behaviour of serving the composed defaults when the settings projection is
 * unavailable. The card still reports the invalid state.
 */
function valuesOf(state: unknown): OmnirouteValues {
  const candidate = state as
    | { status?: string; values?: Partial<OmnirouteValues> }
    | null
    | undefined;
  if (candidate?.status === "ready" && candidate.values) {
    return { ...defaultValues(), ...candidate.values };
  }
  return defaultValues();
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(omnirouteSettings);

  const readValues = async (): Promise<OmnirouteValues> => valuesOf(await settings.read());

  const tools = createOmnirouteTools(readValues);

  // Every agent gets the six tools. The DSH plugin registered them on the
  // global tool service, so no label/provider filter applies here either.
  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, ...tools],
  }));

  // "Check quota": the same exact-caps/usage report the model tool returns.
  server.handle(quotaRpc, async () => {
    const values = await readValues();
    return {
      ok: true as const,
      report: await withSettings(values, () => checkQuota(values)),
    };
  });

  // "List search providers" / "List fetch providers": the same two-source
  // catalog the quota tool uses. A degraded catalog still answers; the card
  // renders the table with the `warning` above it. Only a completely
  // unavailable catalog is an error, carrying the note with the exact fix.
  server.handle(providersRpc, async () => {
    const values = await readValues();
    const { catalog, source, error } = await withSettings(values, () => providerCatalog(values));
    const warning = withSettings(values, () => catalogNote(values, source, error));
    if (catalog.length === 0) {
      throw new Error(warning || "provider catalog unavailable");
    }
    return { ok: true as const, catalog, source, warning };
  });

  return () => {};
}
