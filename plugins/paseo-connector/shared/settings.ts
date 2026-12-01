import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Connector settings — PUBLIC CONFIGURATION ONLY.
 *
 * This connector stores a credential REFERENCE NAME per provider alias
 * (`GITHUB_TOKEN`), never the value: a card shows `default → GITHUB_TOKEN`,
 * and the value is resolved per call from `.credential.yaml`, the environment,
 * or a `.env`.
 *
 * There is deliberately no token field. The only secret-ish values that ever
 * existed in the old Paseo port are kept below as legacy fields so an upgrade
 * can move them into the reference store once and then clear them; the client
 * never renders them.
 *
 * Login is OAuth for every provider and writes into the reference store:
 *   GitHub      device flow — no callback, works behind any network.
 *   Cloudflare  authorization code + PKCE (public client, no secret).
 *   Gitea       authorization code (client id + a client-secret REFERENCE).
 *
 * Paseo plugins cannot register same-origin HTTP routes, so the two redirect
 * flows land on a listener this plugin runs itself (`oauthPort`). Publish that
 * port next to 6767 for a remote daemon, and set `oauthCallbackOrigin` to the
 * origin the provider will redirect to.
 */

const aliasMap = z.record(z.string(), z.string()).default({});

const providerSection = (credentialRef: string, refreshCredentialRef: string) =>
  z.object({
    /** Alias used when a call names no alias. */
    defaultAlias: z.string().default("default"),
    /** Credential reference NAME for the default alias. */
    credentialRef: z.string().default(credentialRef),
    /** Extra aliases: alias name → credential reference name. */
    aliases: aliasMap,
    /** Credential reference NAME for the refresh half of an OAuth grant. */
    refreshCredentialRef: z.string().default(refreshCredentialRef),
    /** Extra aliases for the refresh reference: alias name → reference name. */
    refreshAliases: aliasMap,
  });

export const connectorSettings = defineSettings({
  id: "connector",
  scope: "host",
  version: 3,
  schema: z.object({
    github: providerSection("GITHUB_TOKEN", "GITHUB_REFRESH_TOKEN").extend({
      /** REST origin; empty = https://api.github.com. */
      apiBase: z.string().default(""),
      /** OPTIONAL reference holding the OAuth App client secret for refresh. */
      clientSecretRef: z.string().default("GITHUB_CLIENT_SECRET"),
    }).prefault({}),
    cloudflare: providerSection("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_REFRESH_TOKEN").extend({
      /** REST origin; empty = https://api.cloudflare.com. */
      apiBase: z.string().default(""),
      /** OAuth origin for dashboard endpoints; empty = https://dash.cloudflare.com. */
      oauthBase: z.string().default(""),
    }).prefault({}),
    gitea: providerSection("GITEA_TOKEN", "GITEA_REFRESH_TOKEN").extend({
      /** REQUIRED for Gitea: the self-hosted origin, e.g. https://git.example.com. */
      apiBase: z.string().default(""),
      /** Accept a self-signed certificate for this one self-hosted instance. */
      allowSelfSigned: z.boolean().default(false),
    }).prefault({}),

    /* ---------------------------------------------------- OAuth (public) */
    /** PUBLIC GitHub OAuth App client id for the device flow. */
    githubDeviceClientId: z.string().default(""),
    /** Space-delimited GitHub scopes the device flow requests at consent. */
    githubRequestedScopes: z.string().default("repo workflow"),
    /** PUBLIC Gitea OAuth2 application client id. */
    giteaOAuthClientId: z.string().default(""),
    /** Reference NAME holding the Gitea OAuth2 application client SECRET. */
    giteaClientSecretRef: z.string().default("GITEA_CLIENT_SECRET"),
    /** PUBLIC Cloudflare PKCE client id (no client secret exists). */
    cloudflareOAuthClientId: z.string().default(""),
    /** Space-separated Cloudflare OAuth scopes (dot form, singular ids). */
    cloudflareOAuthScopes: z.string().default(""),
    /** Optional redirect ORIGIN override for Cloudflare. */
    cloudflareCallbackOrigin: z.string().default(""),
    /** Optional redirect ORIGIN override for Gitea. */
    giteaCallbackOrigin: z.string().default(""),
    /**
     * Which callback path the authorize call sends. Legacy is the route the
     * Paseo app already serves and the listener also answers; DSH is the
     * `/api/connector/oauth/...` path and needs an explicit proxy route when the
     * origin is not the listener itself.
     */
    /**
     * Empty means auto: the listener-only (fresh) install uses the
     * DSH-compatible path, while an explicit page origin keeps the legacy path
     * that Paseo already serves. Existing documents are migrated to `legacy`.
     */
    cloudflareCallbackStyle: z.enum(["", "legacy", "dsh"]).default(""),
    giteaCallbackStyle: z.enum(["", "legacy", "dsh"]).default(""),

    /* ------------------------------------------------------ behavior */
    /** Maximum characters one tool result keeps. */
    outputLimit: z.number().int().min(512).max(200_000).default(8000),
    /** Per-request timeout for provider API calls. */
    requestTimeoutMs: z.number().int().min(1_000).max(120_000).default(20_000),

    /* ------------------------------------------------------- legacy */
    /**
     * Fields written by the first Paseo port. They are retained so upgrading
     * never drops a user's configuration; the server moves the one secret
     * (`giteaClientSecret`) into the reference store and clears it.
     * @deprecated
     */
    githubClientId: z.string().default(""),
    githubScopes: z.string().default("repo workflow"),
    cloudflareClientId: z.string().default(""),
    cloudflareScopes: z.string().default(""),
    giteaBaseUrl: z.string().default(""),
    giteaClientId: z.string().default(""),
    giteaClientSecret: z.string().default(""),
    giteaScopes: z.string().default(""),
    oauthCallbackOrigin: z.string().default(""),
    oauthPort: z.number().int().min(1024).max(65535).default(53682),
    githubApiBase: z.string().default("https://api.github.com"),
    cloudflareApiBase: z.string().default("https://api.cloudflare.com"),
  }),
  /**
   * V1 → V2. The old document had flat `clientId` / `scopes` / `baseUrl`
   * fields. Map the public ones onto the new sections; keep the legacy keys
   * untouched so a downgrade still sees them. The Gitea client secret is
   * moved out of the document by the server after registration, through the
   * credential store (a sync settings migration cannot write that store).
   */
  migrate(values, fromVersion) {
    if (fromVersion >= 3) return values;
    const previous = values && typeof values === "object" ? (values as Record<string, unknown>) : {};
    if (fromVersion >= 2) {
      // Version 2 used `oauthCallbackOrigin` as a shared fallback. Materialize
      // it into each empty per-provider field now, so the v3 resolver can stop
      // consulting the shared value and a later clear really derives the
      // listener origin. Existing per-provider fields win.
      const shared = typeof previous.oauthCallbackOrigin === "string"
        ? previous.oauthCallbackOrigin.trim().replace(/\/+$/u, "")
        : "";
      const giteaOrigin = typeof previous.giteaCallbackOrigin === "string"
        ? previous.giteaCallbackOrigin.trim()
        : "";
      const cloudflareOrigin = typeof previous.cloudflareCallbackOrigin === "string"
        ? previous.cloudflareCallbackOrigin.trim()
        : "";
      const port = typeof previous.oauthPort === "number" && Number.isInteger(previous.oauthPort)
        ? previous.oauthPort
        : 53682;
      // v2 with no origin used the loopback listener verbatim. Preserve the
      // complete registered URI; clearing the field later deliberately derives
      // from the browser tab in v3.
      const loopback = `http://127.0.0.1:${port}`;
      return {
        ...previous,
        giteaCallbackOrigin: giteaOrigin || shared || loopback,
        cloudflareCallbackOrigin: cloudflareOrigin || shared || loopback,
        // Version 2 documents predate the path selector. Keep their previously
        // registered URI working instead of silently switching to the DSH path.
        giteaCallbackStyle: "legacy",
        cloudflareCallbackStyle: "legacy",
      };
    }
    const old = values && typeof values === "object" ? (values as Record<string, unknown>) : {};
    const text = (key: string): string => (typeof old[key] === "string" ? (old[key] as string) : "");
    const base = text("giteaBaseUrl").trim().replace(/\/$/, "");
    const callbackOrigin = text("oauthCallbackOrigin").trim().replace(/\/$/, "");
    return {
      ...old,
      github: {
        ...(typeof old.github === "object" && old.github !== null ? (old.github as Record<string, unknown>) : {}),
        apiBase: typeof (old.github as Record<string, unknown> | undefined)?.apiBase === "string"
          ? (old.github as Record<string, unknown>).apiBase
          : text("githubApiBase"),
      },
      cloudflare: {
        ...(typeof old.cloudflare === "object" && old.cloudflare !== null ? (old.cloudflare as Record<string, unknown>) : {}),
        apiBase: typeof (old.cloudflare as Record<string, unknown> | undefined)?.apiBase === "string"
          ? (old.cloudflare as Record<string, unknown>).apiBase
          : text("cloudflareApiBase"),
      },
      gitea: {
        ...(typeof old.gitea === "object" && old.gitea !== null ? (old.gitea as Record<string, unknown>) : {}),
        apiBase: typeof (old.gitea as Record<string, unknown> | undefined)?.apiBase === "string"
          ? (old.gitea as Record<string, unknown>).apiBase
          : base,
      },
      githubDeviceClientId: text("githubDeviceClientId") || text("githubClientId"),
      githubRequestedScopes: text("githubRequestedScopes") || text("githubScopes") || "repo workflow",
      giteaOAuthClientId: text("giteaOAuthClientId") || text("giteaClientId"),
      cloudflareOAuthClientId: text("cloudflareOAuthClientId") || text("cloudflareClientId"),
      cloudflareOAuthScopes: text("cloudflareOAuthScopes") || text("cloudflareScopes"),
      cloudflareCallbackOrigin: text("cloudflareCallbackOrigin") || callbackOrigin,
      giteaCallbackOrigin: text("giteaCallbackOrigin") || callbackOrigin,
      // Keep an existing OAuth registration working after the path selector is
      // introduced; fresh documents still default to auto.
      giteaCallbackStyle: "legacy",
      cloudflareCallbackStyle: "legacy",
    };
  },
});

export type ConnectorValues = z.infer<typeof connectorSettings.schema>;

/** Schema defaults, so a fresh document and `EMPTY_CONNECTOR_VALUES` cannot drift. */
export const EMPTY_CONNECTOR_VALUES: ConnectorValues = connectorSettings.schema.parse({});
