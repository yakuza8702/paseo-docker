import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Connector settings — PUBLIC CONFIGURATION ONLY.
 *
 * There is deliberately no token field here, and none on the page: a credential
 * is created by a login, never typed. Tokens live in the plugin's own
 * `credentials.json` (mode 0600, next to the daemon home), which the server half
 * reads and writes directly. That mirrors the DSH bundle's split — a reference in
 * config, the value in DSH's own store — and keeps a token out of the settings
 * document and off the RPC boundary entirely.
 *
 * Login flows:
 *   GitHub      OAuth device flow — no callback, works behind any network.
 *   Cloudflare  OAuth authorization code + PKCE (public client, no secret).
 *   Gitea       OAuth authorization code (client id + secret).
 *
 * Paseo plugins cannot register same-origin HTTP routes, so the two redirect
 * flows land on a listener this plugin runs itself (`oauthPort`). Publish that
 * port next to 6767 for a remote daemon, and set `oauthCallbackOrigin` to the
 * origin the provider will redirect to.
 */
export const connectorSettings = defineSettings({
  id: "connector",
  scope: "host",
  version: 1,
  schema: z.object({
    /** Public OAuth App client id for the GitHub device flow. */
    githubClientId: z.string().default(""),
    /** Space-delimited scopes; "repo workflow" is what the tools need. */
    githubScopes: z.string().default("repo workflow"),

    /** Public PKCE client id from Manage Account → OAuth clients. */
    cloudflareClientId: z.string().default(""),
    cloudflareScopes: z.string().default(""),

    /** Self-hosted origin, e.g. https://git.example.com. */
    giteaBaseUrl: z.string().default(""),
    giteaClientId: z.string().default(""),
    giteaClientSecret: z.string().default(""),
    giteaScopes: z.string().default(""),

    /** Origin the provider redirects back to; empty = derive from the request. */
    oauthCallbackOrigin: z.string().default(""),
    /** Local port this plugin listens on for the two redirect flows. */
    oauthPort: z.number().int().min(1024).max(65535).default(53682),

    githubApiBase: z.string().default("https://api.github.com"),
    cloudflareApiBase: z.string().default("https://api.cloudflare.com"),
  }),
});

export type ConnectorValues = z.infer<typeof connectorSettings.schema>;

export const EMPTY_CONNECTOR_VALUES: ConnectorValues = {
  githubClientId: "",
  githubScopes: "repo workflow",
  cloudflareClientId: "",
  cloudflareScopes: "",
  giteaBaseUrl: "",
  giteaClientId: "",
  giteaClientSecret: "",
  giteaScopes: "",
  oauthCallbackOrigin: "",
  oauthPort: 53682,
  githubApiBase: "https://api.github.com",
  cloudflareApiBase: "https://api.cloudflare.com",
};
