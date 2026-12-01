/**
 * Connector — Paseo plugin (server half).
 *
 * WHAT THIS REPLACES
 * ------------------
 * The DSH bundle (`@local/connector`) registered `connector_*` tools on a global
 * registry and answered `/api/connector` routes on its own host. Paseo has
 * neither surface:
 *
 *   DSH `ctx.tool(...)`             -> `defineAgentTool` + `agent.open.before`
 *   DSH `/api/connector` routes     -> `server.handle(<defineRpc>)`
 *   DSH OAuth callback routes       -> this plugin's own listener (`oauth.ts`)
 *   DSH `credentials.yaml` refs     -> `plugin-connector/credentials.json` (0600)
 *
 * LOGIN IS OAUTH FOR EVERY PROVIDER. There is no token field anywhere:
 * GitHub runs the device flow, Cloudflare a PKCE authorization-code flow, Gitea
 * an authorization-code flow.
 */
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

import {
  connectorLoginCompleteRpc,
  connectorLoginPollRpc,
  connectorLoginStartRpc,
  connectorTestRpc,
  connectorLogoutRpc,
  connectorStatusRpc,
} from "./shared/contracts";
import { connectorSettings, EMPTY_CONNECTOR_VALUES, type ConnectorValues } from "./shared/settings";
import { clearCredential } from "./server/credentials";
import {
  READ_ACTIONS,
  WRITE_ACTIONS,
  cloudflare,
  listRepos,
  providerStates,
  putFile,
  readFile,
  readTree,
  repoAction,
  requireProvider,
} from "./server/operations";
import {
  beginGithubWatch,
  beginRedirect,
  callbackBase,
  callbackUrlFor,
  completeRedirect,
  ensureCallbackServer,
  resultOf,
  watchStatus,
  startGithubDevice,
} from "./server/oauth";

const TOOL_NAMES = [
  "connector_status",
  "connector_repos_list",
  "connector_repo_actions",
  "connector_file",
  "connector_cloudflare",
];

function valuesOf(state: unknown): ConnectorValues {
  const candidate = state as { status?: string; values?: Partial<ConnectorValues> } | null;
  if (candidate?.status === "ready" && candidate.values) {
    return { ...EMPTY_CONNECTOR_VALUES, ...candidate.values };
  }
  return EMPTY_CONNECTOR_VALUES;
}

function summarize(value: unknown, limit = 6000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n… (truncated)` : text;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connectorSettings);
  const readValues = async (): Promise<ConnectorValues> => valuesOf(await settings.read());

  // Best effort: the redirect flows need this listener, the device flow does not.
  void readValues()
    .then((values) => ensureCallbackServer(values.oauthPort, readValues))
    .catch(() => undefined);

  /* ---------------------------------------------------------------- tools */

  const connectorStatus = defineAgentTool({
    name: "connector_status",
    title: "Connector status",
    description:
      "READ ✓ Report which connector providers are connected for this host, and the signed-in " +
      "account for each — never a token. Call this first: the repository tools take a `provider` " +
      "argument and only a connected provider will answer. A provider that reports not connected " +
      "has to be signed in from the Connector page in Paseo.",
    input: z.object({}),
    async execute() {
      const states = await providerStates(await readValues());
      const lines = states.map(
        (state) =>
          `${state.id}: ${state.connected ? `connected${state.login ? ` as ${state.login}` : ""}` : "not connected"}`,
      );
      return { text: lines.join("\n"), structuredContent: { providers: states } };
    },
  });

  const connectorReposList = defineAgentTool({
    name: "connector_repos_list",
    title: "List repositories",
    description:
      "READ ✓ List repositories for a connected account, most recently pushed first. " +
      "Set provider to \"github\" (default) or \"gitea\".",
    input: z.object({
      provider: z.enum(["github", "gitea"]).default("github"),
      limit: z.number().int().min(1).max(100).optional(),
      visibility: z.enum(["all", "public", "private"]).optional(),
    }),
    async execute(input) {
      const provider = await requireProvider(await readValues(), input.provider);
      const result = await listRepos(provider, input);
      if (result.repos.length === 0) return { text: "No repositories returned." };
      const text = result.repos
        .map((repo) => `${repo.full_name}${repo.private ? " (private)" : ""} [${repo.default_branch}]`)
        .join("\n");
      return { text, structuredContent: result };
    },
  });

  const connectorRepoActions = defineAgentTool({
    name: "connector_repo_actions",
    title: "Repository actions",
    description:
      `One tool for repository verbs. Reads: ${READ_ACTIONS.join(", ")}. ` +
      `Writes: ${WRITE_ACTIONS.join(", ")}. READ ✓ actions are unrestricted; WRITE ⚠ actions ` +
      "modify the repository and should be confirmed by the user first.",
    input: z.object({
      provider: z.enum(["github", "gitea"]).default("github"),
      owner: z.string().min(1),
      repo: z.string().min(1),
      action: z.enum([...READ_ACTIONS, ...WRITE_ACTIONS]),
      number: z.string().optional(),
      path: z.string().optional(),
      title: z.string().optional(),
      body: z.string().optional(),
      state: z.enum(["open", "closed"]).optional(),
      labels: z.array(z.string()).optional(),
      method: z.enum(["merge", "squash", "rebase"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async execute(input) {
      const provider = await requireProvider(await readValues(), input.provider);
      const result = await repoAction(provider, input);
      return { text: summarize(result), structuredContent: result };
    },
  });

  const connectorFile = defineAgentTool({
    name: "connector_file",
    title: "Repository files",
    description:
      "READ ✓ read_tree and read_file, WRITE ⚠ put_file (one commit per call). Paths are relative to the repository root.",
    input: z.object({
      provider: z.enum(["github", "gitea"]).default("github"),
      owner: z.string().min(1),
      repo: z.string().min(1),
      action: z.enum(["read_tree", "read_file", "put_file"]),
      path: z.string().optional(),
      ref: z.string().optional(),
      content: z.string().optional(),
      message: z.string().optional(),
      sha: z.string().optional(),
      branch: z.string().optional(),
    }),
    async execute(input) {
      const provider = await requireProvider(await readValues(), input.provider);
      if (input.action === "read_tree") {
        const result = await readTree(provider, input);
        return { text: summarize(result), structuredContent: result };
      }
      if (input.action === "read_file") {
        if (!input.path) throw new Error("read_file needs a path");
        const result = await readFile(provider, { ...input, path: input.path });
        return { text: result.content, structuredContent: { path: result.path, sha: result.sha } };
      }
      if (!input.path) throw new Error("put_file needs a path");
      if (input.content === undefined) throw new Error("put_file needs content");
      const result = await putFile(provider, {
        owner: input.owner,
        repo: input.repo,
        path: input.path,
        content: input.content,
        message: input.message ?? `Update ${input.path}`,
        sha: input.sha,
        branch: input.branch,
      });
      return { text: summarize(result), structuredContent: result };
    },
  });

  const connectorCloudflare = defineAgentTool({
    name: "connector_cloudflare",
    title: "Cloudflare",
    description:
      "READ ✓ zones, dns_records. WRITE ⚠ dns_record_create, dns_record_delete.",
    input: z.object({
      action: z.enum(["zones", "dns_records", "dns_record_create", "dns_record_delete"]),
      zone: z.string().optional(),
      name: z.string().optional(),
      type: z.string().optional(),
      content: z.string().optional(),
      recordId: z.string().optional(),
      proxied: z.boolean().optional(),
      ttl: z.number().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async execute(input) {
      const provider = await requireProvider(await readValues(), "cloudflare");
      const result = await cloudflare(provider, input);
      return { text: summarize(result), structuredContent: result };
    },
  });

  const tools = [connectorStatus, connectorReposList, connectorRepoActions, connectorFile, connectorCloudflare];

  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, ...tools],
  }));

  /* ------------------------------------------------------------- login RPC */

  server.handle(connectorStatusRpc, async () => {
    const values = await readValues();
    const watch = watchStatus("github");
    return {
      providers: await providerStates(values),
      tools: TOOL_NAMES,
      callbackBase: callbackBase(values),
      pendingLogin: watch
        ? {
            provider: "github" as const,
            status: watch.status,
            message: watch.message,
            login: watch.login,
            userCode: watch.userCode,
            verificationUri: watch.verificationUri,
          }
        : null,
    };
  });

  server.handle(connectorLoginStartRpc, async ({ provider }) => {
    const values = await readValues();

    if (provider === "github") {
      const clientId = values.githubClientId.trim();
      if (!clientId) return { mode: "error" as const, message: "Set the GitHub OAuth App client id first." };
      try {
        const start = await beginGithubWatch(values);
        return {
          mode: "device" as const,
          userCode: start.userCode,
          verificationUri: start.verificationUri,
          expiresInSeconds: start.expiresInSeconds,
          intervalSeconds: start.intervalSeconds,
          clientId,
        };
      } catch (error) {
        return { mode: "error" as const, message: error instanceof Error ? error.message : String(error) };
      }
    }

    try {
      await ensureCallbackServer(values.oauthPort, readValues);
      const redirectUri = callbackUrlFor(values, provider);
      const { authorizeUrl } = beginRedirect(values, provider, redirectUri);
      return { mode: "redirect" as const, authorizeUrl, redirectUri };
    } catch (error) {
      return { mode: "error" as const, message: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(connectorLoginPollRpc, async ({ provider }) => {
    const values = await readValues();

    if (provider === "github") {
      const watch = watchStatus("github");
      if (!watch) return { status: "idle" as const, message: "No GitHub login is in progress.", login: null };
      return { status: watch.status, message: watch.message, login: watch.login };
    }

    // Redirect flows land on the listener; the page reads that result here.
    const result = resultOf(provider);
    if (result) {
      return { status: result.status, message: result.message, login: result.login };
    }
    return { status: "pending" as const, message: "Waiting for the browser to come back…", login: null };
  });

  server.handle(connectorLoginCompleteRpc, async ({ provider, code }) => {
    if (provider === "github") {
      return { ok: false, message: "GitHub uses the device flow; poll it instead." };
    }
    const values = await readValues();
    return completeRedirect(values, provider, code.trim());
  });

  server.handle(connectorTestRpc, async ({ provider }) => {
    try {
      const values = await readValues();
      const resolved = await requireProvider(values, provider);
      if (provider === "github") {
        await listRepos(resolved, { limit: 1 });
        return { ok: true, message: "GitHub answered with a repository list." };
      }
      if (provider === "cloudflare") {
        await cloudflare(resolved, { action: "zones", limit: 1 });
        return { ok: true, message: "Cloudflare answered with a zone list." };
      }
      const response = await fetch(`${resolved.apiBase}/api/v1/user`, {
        headers: { Authorization: `token ${resolved.token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`gitea ${response.status} ${response.statusText}`);
      return { ok: true, message: "Gitea answered the user endpoint." };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(connectorLogoutRpc, async ({ provider }) => {
    await clearCredential(provider);
    return { ok: true };
  });

  return () => {};
}
