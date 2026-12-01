import type { PluginClientContext } from "@getpaseo/plugin/client";

import { connectorLoginCompleteRpc } from "../shared/contracts";
import { callbackProviderFromPath, parseCallbackQuery } from "../shared/callbacks";

/**
 * Finish a redirect login from inside the app.
 *
 * WHY THIS EXISTS
 * ---------------
 * The plugin's own listener answers `…/oauth/callback/<provider>` on its own
 * port. Behind a reverse proxy that forwards everything to the daemon, the same
 * URL instead reaches the Paseo SPA, which shows "Unmatched Route" — the
 * provider's `code` is in the address bar and nobody exchanges it.
 *
 * So the client half does it: when the app loads on that path it takes `code`
 * out of the URL, exchanges it over RPC, and rewrites the address to `/`. No
 * proxy path rule and no second hostname are required.
 *
 * The listener still handles the same URL when the proxy DOES route it there,
 * so both arrangements work.
 */

declare const window:
  | {
      location?: { pathname: string; search: string; href: string };
      history?: { replaceState(data: unknown, title: string, url: string): void };
    }
  | undefined;

export async function completeOAuthFromUrl(client: PluginClientContext): Promise<void> {
  try {
    if (typeof window === "undefined" || !window?.location) return;
    const provider = callbackProviderFromPath(window.location.pathname);
    if (provider === null) return;

    const query = parseCallbackQuery(window.location.search);
    if (query.code === "" || query.state === "") return;

    // The app has just booted, so the daemon socket may not be up yet. Retry
    // before giving up: the code is single-use, so a lost attempt costs a login.
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await client.rpc(connectorLoginCompleteRpc, { provider, code: query.code, state: query.state });
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    if (lastError) return;

    // Leave the callback URL behind so a reload does not replay a spent code.
    try {
      window.history?.replaceState({}, "", "/");
    } catch {
      // A host that blocks history rewrites still completed the login.
    }
  } catch {
    // A failed exchange is already reported on the Connector card.
  }
}
