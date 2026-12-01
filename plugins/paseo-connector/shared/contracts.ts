import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const providerId = z.enum(["github", "gitea", "cloudflare"]);

export const livenessSchema = z.object({
  state: z.enum(["live", "expired", "unreachable", "unknown"]),
  login: z.string().optional(),
  reason: z.string().optional(),
});

/** One alias row: the reference NAME and public facts about it. Never a value. */
export const aliasStateSchema = z.object({
  alias: z.string(),
  credentialRef: z.string(),
  resolved: z.boolean(),
  /** `file`, `env`, `user-env` or `project-env`; never a value. */
  source: z.string().nullable(),
  refreshCredentialRef: z.string(),
  refreshResolved: z.boolean(),
  liveness: livenessSchema.nullable(),
});

/** Per-provider state. Never carries a token value. */
export const providerStateSchema = z.object({
  id: providerId,
  label: z.string(),
  /** At least one alias resolves. */
  connected: z.boolean(),
  login: z.string().nullable(),
  detail: z.string().nullable(),
  /** Default alias's reference name. */
  credentialRef: z.string(),
  /** Whether the default alias has a resolving refresh reference. */
  autoRenew: z.boolean(),
  /** Where the default alias resolves from, e.g. `file`; never a value. */
  storedAt: z.string(),
  source: z.string().nullable(),
  defaultAlias: z.string(),
  aliases: z.array(aliasStateSchema),
  /** Gitea only: the instance origin shown by the Base URL form. */
  baseUrl: z.string().nullable(),
});

export const connectorStatusRpc = defineRpc({
  name: "connector.status",
  input: z.object({
    /** Probe token liveness with one cheap authenticated call per resolved alias. */
    probe: z.boolean().optional(),
  }),
  output: z.object({
    providers: z.array(providerStateSchema),
    tools: z.array(z.string()),
    callbackBase: z.string().nullable(),
    /** Where managed references live; a path, never a value. */
    storePath: z.string(),
    /** Non-secret setup facts for the login panel. */
    settings: z.object({
      giteaBaseUrl: z.string(),
      githubClientId: z.string(),
      giteaClientId: z.string(),
      cloudflareClientId: z.string(),
      githubClientIdConfigured: z.boolean(),
      giteaClientIdConfigured: z.boolean(),
      cloudflareClientIdConfigured: z.boolean(),
      giteaClientSecretConfigured: z.boolean(),
      /** True only when the settings secret exactly equals the resolved ref. */
      legacyGiteaClientSecretMatchesRef: z.boolean(),
      giteaCallbackOrigin: z.string(),
      cloudflareCallbackOrigin: z.string(),
      giteaCallbackStyle: z.enum(["", "legacy", "dsh"]),
      cloudflareCallbackStyle: z.enum(["", "legacy", "dsh"]),
      callback: z.object({
        gitea: z.object({
          origin: z.string(),
          uri: z.string(),
          style: z.enum(["legacy", "dsh"]),
          configured: z.boolean(),
        }),
        cloudflare: z.object({
          origin: z.string(),
          uri: z.string(),
          style: z.enum(["legacy", "dsh"]),
          configured: z.boolean(),
        }),
      }),
    }),
    /** An in-flight login, so a reloaded page can restore the card. */
    pendingLogin: z
      .object({
        provider: providerId,
        status: z.enum(["pending", "connected", "error"]),
        message: z.string(),
        login: z.string().nullable(),
        userCode: z.string().nullable(),
        verificationUri: z.string().nullable(),
      })
      .nullable(),
  }),
});

/**
 * Start a login. GitHub answers `mode: "device"` (show a code, poll);
 * Cloudflare and Gitea answer `mode: "redirect"` (open a URL).
 */
export const connectorLoginStartRpc = defineRpc({
  name: "connector.login.start",
  input: z.object({
    provider: providerId,
    alias: z.string().optional(),
    /** Origin derived from the browser tab (web); validated server-side. */
    redirectOrigin: z.string().optional(),
    /** Path style chosen for this attempt; defaults to the configured style. */
    callbackStyle: z.enum(["legacy", "dsh"]).optional(),
  }),
  output: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("device"),
      userCode: z.string(),
      verificationUri: z.string(),
      expiresInSeconds: z.number(),
      intervalSeconds: z.number(),
      clientId: z.string(),
    }),
    z.object({
      mode: z.literal("redirect"),
      authorizeUrl: z.string(),
      redirectUri: z.string(),
    }),
    z.object({
      mode: z.literal("error"),
      message: z.string(),
    }),
  ]),
});

/** Poll one in-flight login (device flow, or a redirect flow that has landed). */
export const connectorLoginPollRpc = defineRpc({
  name: "connector.login.poll",
  input: z.object({ provider: providerId }),
  output: z.object({
    status: z.enum(["idle", "pending", "connected", "error"]),
    message: z.string(),
    login: z.string().nullable(),
  }),
});

/** Finish a redirect flow by pasting the full callback URL (code + state). */
export const connectorLoginCompleteRpc = defineRpc({
  name: "connector.login.complete",
  input: z.object({ provider: providerId, code: z.string().min(1), state: z.string().optional() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/**
 * Store the Gitea OAuth2 application client secret. WRITE/transient: the value
 * is accepted once, written through the configured reference, and never
 * returned or logged.
 */
export const connectorSecretSetRpc = defineRpc({
  name: "connector.secret.set",
  input: z.object({ provider: z.literal("gitea"), secret: z.string().min(1).max(4096) }),
  output: z.object({ ok: z.boolean(), credentialRef: z.string() }),
});

/** Live check: make one real call with the resolved token. */
export const connectorTestRpc = defineRpc({
  name: "connector.test",
  input: z.object({ provider: providerId, alias: z.string().optional() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export const connectorLogoutRpc = defineRpc({
  name: "connector.logout",
  input: z.object({ provider: providerId, alias: z.string().optional() }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export type ProviderState = z.infer<typeof providerStateSchema>;
export type AliasState = z.infer<typeof aliasStateSchema>;
export type Liveness = z.infer<typeof livenessSchema>;
