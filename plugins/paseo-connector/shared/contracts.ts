import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const providerId = z.enum(["github", "gitea", "cloudflare"]);

/** Per-provider state. Never carries a token value. */
export const providerStateSchema = z.object({
  id: providerId,
  label: z.string(),
  connected: z.boolean(),
  login: z.string().nullable(),
  detail: z.string().nullable(),
  /** Name of the stored credential, shown as the reference (never its value). */
  credentialRef: z.string(),
  /** True when the login returned a refresh token. */
  autoRenew: z.boolean(),
  /** Where the credential lives, relative to the daemon home. */
  storedAt: z.string(),
});

export const connectorStatusRpc = defineRpc({
  name: "connector.status",
  input: z.object({}),
  output: z.object({
    providers: z.array(providerStateSchema),
    tools: z.array(z.string()),
    callbackBase: z.string().nullable(),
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
  input: z.object({ provider: providerId }),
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

/** Finish a redirect flow by pasting the `code` from the callback URL. */
export const connectorLoginCompleteRpc = defineRpc({
  name: "connector.login.complete",
  input: z.object({ provider: providerId, code: z.string().min(1) }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

/** Live check: make one real call with the stored token. */
export const connectorTestRpc = defineRpc({
  name: "connector.test",
  input: z.object({ provider: providerId }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});

export const connectorLogoutRpc = defineRpc({
  name: "connector.logout",
  input: z.object({ provider: providerId }),
  output: z.object({ ok: z.boolean() }),
});

export type ProviderState = z.infer<typeof providerStateSchema>;
