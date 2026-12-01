/**
 * Connector — Paseo plugin (server half).
 *
 * A 1:1 port of the DSH connector's status model, adapted to Paseo:
 *
 *   DSH `ctx.tool(...)`             -> `defineAgentTool` + `agent.open.before`
 *   DSH `/api/connector` routes     -> `server.handle(<defineRpc>)`
 *   DSH OAuth callback routes       -> this plugin's own listener (`server/oauth.ts`)
 *   DSH `credentials.yaml` refs     -> the same `.credentials.yaml` format,
 *                                      plus the environment and `.env` files
 *
 * The page is reference-only: every alias names a credential REFERENCE, and
 * the value never enters the client or a tool result. The only writes to the
 * credential document are OAuth callbacks (access + refresh tokens), a Logout
 * (unset), and the one-time migration from the first Paseo port.
 */
import { defineAgentTool } from "@getpaseo/plugin/server";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

import {
  connectorLoginCompleteRpc,
  connectorLoginPollRpc,
  connectorLoginStartRpc,
  connectorLogoutRpc,
  connectorSecretSetRpc,
  connectorStatusRpc,
  connectorTestRpc,
} from "./shared/contracts";
import { connectorSettings, EMPTY_CONNECTOR_VALUES, type ConnectorValues } from "./shared/settings";
import {
  aliasNameOf,
  assertProvider,
  clientSecretRefName,
  describeCredential,
  migrateLegacyCredentials,
  refNameOf,
  refreshRefNameOf,
  resolveSecret,
  setSecret,
  storePath,
  unsetSecret,
} from "./server/credentials";
import {
  CLOUDFLARE_READ_ACTIONS,
  CLOUDFLARE_WRITE_ACTIONS,
  READ_ACTIONS,
  WRITE_ACTIONS,
  clone,
  cloudflare,
  forgetRefreshState,
  giteaBaseUrl,
  listRepos,
  providerStates,
  pull,
  push,
  putFile,
  readFile,
  readTree,
  repoAction,
  requireProvider,
  testConnection,
} from "./server/operations";
import {
  abortProvider,
  beginGithubWatch,
  beginRedirect,
  callbackBase,
  callbackStyleOf,
  callbackUrlFor,
  completeRedirect,
  redirectUriForAttempt,
  ensureCallbackServer,
  resultOf,
  stopCallbackServer,
  watchStatus,
} from "./server/oauth";

const TOOL_NAMES = [
  "connector_status",
  "connector_repos_list",
  "connector_repo_actions",
  "connector_file",
  "connector_cloudflare",
  "connector_push",
  "connector_clone",
  "connector_pull",
];

/**
 * The one model-facing paragraph. One fact per line, telegraphic, so every
 * tool description can stay short without hiding the read/write boundary.
 */
const CONNECTOR_PROMPT = [
  "Connector (`connector_*`) on GitHub/Gitea/Cloudflare, through credential REFERENCES: an alias names one (`GITHUB_TOKEN`) that is resolved per call. Never ask the user for a credential and never repeat one — no value is returned or derived; `connector_status` prints the reference name only.",
  "`READ ✓` unrestricted; `WRITE ⚠` approval-gated. Slots: provider, alias (default: provider default), owner, repo, action; Cloudflare owner = account id and repo = Pages project.",
  "`connector_status` first. `connector_file`: read_tree/read_file read, put_file commits. `connector_repo_actions` mixes reads and writes — the action list states which. Cloudflare verbs live only in `connector_cloudflare`. `connector_clone` and `connector_pull` use private HTTPS Git auth for GitHub/Gitea; `connector_push` remains dry-run by default.",
  "A 401 means the token expired or was revoked: the plugin refreshes once through the refresh reference and retries; if that is refused, use Login or store a fresh credential. A plain 403 means the granted scope is insufficient.",
].join(" ");

function valuesOf(state: unknown): ConnectorValues {
  const candidate = state as { status?: string; values?: Partial<ConnectorValues> } | null;
  if (candidate?.status === "ready" && candidate.values) {
    const saved = candidate.values;
    return {
      ...EMPTY_CONNECTOR_VALUES,
      ...saved,
      github: { ...EMPTY_CONNECTOR_VALUES.github, ...(saved.github ?? {}) },
      cloudflare: { ...EMPTY_CONNECTOR_VALUES.cloudflare, ...(saved.cloudflare ?? {}) },
      gitea: { ...EMPTY_CONNECTOR_VALUES.gitea, ...(saved.gitea ?? {}) },
    };
  }
  return EMPTY_CONNECTOR_VALUES;
}

function summarize(value: unknown, limit = 8000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}\n… (truncated)` : text;
}

function effectiveGithubClientId(values: ConnectorValues): string {
  return (values.githubDeviceClientId || values.githubClientId).trim();
}

function effectiveGiteaClientId(values: ConnectorValues): string {
  return (values.giteaOAuthClientId || values.giteaClientId).trim();
}

function effectiveCloudflareClientId(values: ConnectorValues): string {
  return (values.cloudflareOAuthClientId || values.cloudflareClientId).trim();
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connectorSettings);

  const readState = async () => settings.read();
  const readValues = async (): Promise<ConnectorValues> => valuesOf(await readState());

  /**
   * FIRST RUN, ONCE. The first Paseo port stored raw tokens in
   * `plugin-connector/credentials.json`; move them into the reference document
   * before any status read. The migration compares values in memory and keeps
   * the old file whenever a newer managed/ambient value differs, so it can
   * never silently discard the only copy.
   */
  let ready: Promise<void> | null = null;
  const ensureReady = async (): Promise<void> => {
    if (ready === null) {
      ready = (async () => {
        const initial = await readValues();
        const migrated = await migrateLegacyCredentials(initial).catch(() => ({
          access: 0,
          refresh: 0,
          removedLegacy: false,
        }));
        if (migrated.access > 0 || migrated.refresh > 0) {
          console.log(
            `[connector] migrated ${migrated.access} access and ${migrated.refresh} refresh reference(s) from the legacy credential file`,
          );
        }

        // The old Gitea client secret sat in the settings document. Move it to
        // its dedicated reference, and only then clear the settings copy. A
        // different value already in the reference store wins; the legacy copy
        // stays in settings rather than being destroyed.
        const state = await readState();
        const current = valuesOf(state);
        const legacySecret = current.giteaClientSecret.trim();
        if (legacySecret !== "") {
          try {
            const ref = clientSecretRefName(current);
            const existing = await resolveSecret(ref);
            if (existing === undefined) {
              await setSecret(ref, legacySecret);
              console.log("[connector] moved the legacy Gitea client secret into its credential reference");
            } else if (existing !== legacySecret) {
              console.warn(
                "[connector] the Gitea client secret reference already resolves a different value; the legacy settings copy was left untouched",
              );
            }
          } catch (error) {
            console.warn(
              `[connector] could not move the legacy Gitea client secret: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }

        try {
          await ensureCallbackServer(current.oauthPort, readValues);
        } catch (error) {
          console.warn(
            `[connector] redirect callback listener unavailable on port ${current.oauthPort}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      })().catch((error) => {
        ready = null;
        console.warn(`[connector] startup migration failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    await ready;
  };

  const values = async (): Promise<ConnectorValues> => {
    await ensureReady();
    return readValues();
  };

  /* ---------------------------------------------------------------- tools */

  const connectorStatus = defineAgentTool({
    name: "connector_status",
    title: "Connector status",
    description:
      "READ ✓ First call: per alias the credential reference NAME, whether it resolves and from which source, " +
      "token liveness, and the Paseo credential document path. Never a token. Pass liveness:false to skip the " +
      "network probes.",
    input: z.object({
      provider: z.enum(["github", "gitea", "cloudflare"]).optional(),
      alias: z.string().optional(),
      liveness: z.boolean().optional(),
      rateLimit: z.boolean().optional(),
    }),
    async execute(input, context) {
      const current = await values();
      const providers = await providerStates(current, {
        provider: input.provider,
        alias: input.alias,
        probe: input.liveness !== false && input.rateLimit !== false,
        projectDir: context.agent.cwd,
      });
      const lines: string[] = [];
      for (const provider of providers) {
        for (const row of provider.aliases) {
          const state = row.resolved
            ? `resolved${row.source ? ` (${row.source})` : ""}${row.liveness ? ` · ${row.liveness.state}` : ""}`
            : "not resolved — store this credential in Paseo";
          lines.push(
            `${provider.id} · ${row.alias} · ref ${row.credentialRef || "(none set)"} · ${state}`,
          );
        }
      }
      lines.push("the credential value is managed outside this plugin; only reference names are stored here");
      lines.push(`Paseo credential document: ${storePath()}`);
      return { text: lines.join("\n"), structuredContent: { providers, storePath: storePath() } };
    },
  });

  const connectorReposList = defineAgentTool({
    name: "connector_repos_list",
    title: "List repositories",
    description:
      "READ ✓ List repositories for a connected account, most recently pushed first. " +
      "Set provider to \"github\" (default) or \"gitea\".",
    input: z.object({
      provider: z.enum(["github", "gitea", "cloudflare"]).default("github"),
      alias: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      visibility: z.enum(["all", "public", "private"]).optional(),
    }),
    async execute(input, context) {
      const current = await values();
      const provider = await requireProvider(current, input.provider, input.alias, context.agent.cwd);
      const result = await listRepos(provider, { ...input, values: current });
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
      "READ ✓ / WRITE ⚠ — one tool for repository verbs; `action` discriminates. " +
      `READ ✓: ${READ_ACTIONS.join(", ")}. ` +
      `WRITE ⚠: ${WRITE_ACTIONS.join(", ")} — modify the repository and should be confirmed by the user first.`,
    input: z.object({
      provider: z.enum(["github", "gitea", "cloudflare"]).default("github"),
      alias: z.string().optional(),
      owner: z.string().optional(),
      repo: z.string().optional(),
      action: z.enum([...READ_ACTIONS, ...WRITE_ACTIONS]),
      number: z.string().optional(),
      path: z.string().optional(),
      title: z.string().optional(),
      body: z.string().optional(),
      state: z.enum(["open", "closed", "all"]).optional(),
      labels: z.array(z.string()).optional(),
      assignees: z.array(z.string()).optional(),
      method: z.enum(["merge", "squash", "rebase"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      ref: z.string().optional(),
      runId: z.string().optional(),
      workflow: z.string().optional(),
      inputs: z.record(z.string(), z.string()).optional(),
      branch: z.string().optional(),
      from: z.string().optional(),
      tag: z.string().optional(),
      sha: z.string().optional(),
      message: z.string().optional(),
      head: z.string().optional(),
      base: z.string().optional(),
      commitTitle: z.string().optional(),
      commitMessage: z.string().optional(),
    }),
    async execute(input, context) {
      if (input.provider === "cloudflare" && input.action !== "actions_logs") {
        throw new Error(`Cloudflare has no repository action "${input.action}"`);
      }
      const current = await values();
      const provider = await requireProvider(current, input.provider, input.alias, context.agent.cwd);
      const result = await repoAction(provider, input, current);
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const connectorFile = defineAgentTool({
    name: "connector_file",
    title: "Repository files",
    description:
      "READ ✓ read_tree and read_file, WRITE ⚠ put_file (one commit per call). Paths are relative to the repository root.",
    input: z.object({
      provider: z.enum(["github", "gitea", "cloudflare"]).default("github"),
      alias: z.string().optional(),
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
    async execute(input, context) {
      if (input.provider === "cloudflare") throw new Error("Cloudflare has no repository files");
      const current = await values();
      const provider = await requireProvider(current, input.provider, input.alias, context.agent.cwd);
      if (input.action === "read_tree") {
        const result = await readTree(provider, input, current);
        return { text: summarize(result, current.outputLimit), structuredContent: result };
      }
      if (input.action === "read_file") {
        if (!input.path) throw new Error("read_file needs a path");
        const result = await readFile(provider, { ...input, path: input.path }, current);
        const text = result.content.length > current.outputLimit
          ? `${result.content.slice(0, current.outputLimit)}\n… (truncated)`
          : result.content;
        return { text, structuredContent: { path: result.path, sha: result.sha, size: result.content.length } };
      }
      if (!input.path) throw new Error("put_file needs a path");
      if (input.content === undefined || input.content === "") throw new Error("put_file needs the whole file content");
      if (!input.branch || input.branch.trim() === "") throw new Error("put_file needs a branch");
      const result = await putFile(
        provider,
        {
          owner: input.owner,
          repo: input.repo,
          path: input.path,
          content: input.content,
          message: input.message ?? `Update ${input.path}`,
          sha: input.sha,
          branch: input.branch,
        },
        current,
      );
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const connectorCloudflare = defineAgentTool({
    name: "connector_cloudflare",
    title: "Cloudflare",
    description:
      `READ ✓ ${CLOUDFLARE_READ_ACTIONS.join(", ")}. ` +
      `WRITE ⚠ ${CLOUDFLARE_WRITE_ACTIONS.join(", ")}. ` +
      "Cloudflare verbs live only in this tool; ids are 32 hex characters.",
    input: z.object({
      action: z.enum([...CLOUDFLARE_READ_ACTIONS, ...CLOUDFLARE_WRITE_ACTIONS]),
      alias: z.string().optional(),
      zone: z.string().optional(),
      account: z.string().optional(),
      scope: z.enum(["zone", "account"]).optional(),
      page: z.number().int().optional(),
      per_page: z.number().int().optional(),
      type: z.string().optional(),
      name: z.string().optional(),
      content: z.string().optional(),
      ttl: z.number().optional(),
      proxied: z.boolean().optional(),
      priority: z.number().optional(),
      comment: z.string().optional(),
      record_id: z.string().optional(),
      recordId: z.string().optional(),
      phase: z.string().optional(),
      ruleset_id: z.string().optional(),
      rule_id: z.string().optional(),
      rule: z.record(z.string(), z.unknown()).optional(),
      rules: z.array(z.record(z.string(), z.unknown())).optional(),
      description: z.string().optional(),
      setting_id: z.string().optional(),
      target: z.enum(["ip", "ip_range", "asn", "country"]).optional(),
      rule_value: z.string().optional(),
      mode: z.enum(["block", "challenge", "managed_challenge", "js_challenge", "whitelist"]).optional(),
      notes: z.string().optional(),
      setting_value: z.string().optional(),
      since: z.string().optional(),
      until: z.string().optional(),
      asn: z.number().int().optional(),
      report: z.enum(["full_report", "day_report"]).optional(),
      date: z.string().optional(),
      httpManagedRulesetId: z.string().optional(),
      overrides: z.record(z.string(), z.unknown()).optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    }),
    async execute(input, context) {
      const current = await values();
      const provider = await requireProvider(current, "cloudflare", input.alias, context.agent.cwd);
      const result = await cloudflare(provider, input, current);
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const connectorPush = defineAgentTool({
    name: "connector_push",
    title: "Push a workspace project",
    description:
      "WRITE ⚠ approval. Dry-run by default: plan the branch/HEAD/dirty files, then call again with dryRun:false once the user agrees. " +
      "The token is handed to git through askpass, never argv or a remote URL.",
    input: z.object({
      provider: z.enum(["github", "gitea", "cloudflare"]).default("github"),
      alias: z.string().optional(),
      path: z.string().min(1),
      owner: z.string().optional(),
      repo: z.string().optional(),
      ref: z.string().optional(),
      private: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    }),
    async execute(input, context) {
      const current = await values();
      const result = await push(current, input, context.agent.cwd);
      const plan = result as { dryRun?: boolean; summary?: string; path?: string; branch?: string; head?: string; dirtyFiles?: number; dirtySample?: string[] };
      if (plan.dryRun === true) {
        return {
          text: `DRY RUN — nothing was sent.\n${plan.summary}\npath=${plan.path}\nbranch=${plan.branch}\nhead=${plan.head === "" ? "(none)" : plan.head}\nuncommitted=${plan.dirtyFiles}${
            (plan.dirtySample ?? []).length === 0 ? "" : `\n${(plan.dirtySample ?? []).join("\n")}`
          }\n\nRepeat with dryRun=false to push.`,
          structuredContent: result,
        };
      }
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const connectorClone = defineAgentTool({
    name: "connector_clone",
    title: "Clone a private repository",
    description:
      "WRITE ⚠ approval — clone a GitHub or Gitea repository into a new directory inside this agent's workspace. " +
      "Uses the selected alias's HTTPS token through a host-bound askpass; the token is never in the URL, argv, config or a credential helper.",
    input: z.object({
      provider: z.enum(["github", "gitea"]).default("github"),
      alias: z.string().optional(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().min(1).describe("New workspace-relative directory (parent must exist)."),
      ref: z.string().optional(),
    }),
    async execute(input, context) {
      const current = await values();
      const result = await clone(current, input, context.agent.cwd);
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const connectorPull = defineAgentTool({
    name: "connector_pull",
    title: "Fast-forward a private repository",
    description:
      "WRITE ⚠ approval — fetch the explicit trusted GitHub/Gitea repository URL and fast-forward the current branch only. " +
      "Fails rather than creating a merge commit, refuses URL rewrites/credential helpers/hooks, and never resets local changes.",
    input: z.object({
      provider: z.enum(["github", "gitea"]).default("github"),
      alias: z.string().optional(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().min(1).describe("Existing workspace-relative repository directory."),
      ref: z.string().optional().describe("Remote branch; defaults to the current branch."),
    }),
    async execute(input, context) {
      const current = await values();
      const result = await pull(current, input, context.agent.cwd);
      return { text: summarize(result, current.outputLimit), structuredContent: result };
    },
  });

  const tools = [
    connectorStatus,
    connectorReposList,
    connectorRepoActions,
    connectorFile,
    connectorCloudflare,
    connectorPush,
    connectorClone,
    connectorPull,
  ];

  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, ...tools],
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), CONNECTOR_PROMPT],
  }));

  /* ------------------------------------------------------------- login RPC */

  server.handle(connectorStatusRpc, async (input) => {
    const current = await values();
    const providers = await providerStates(current, { probe: input.probe === true });
    const watch = watchStatus("github");
    const secretRef = clientSecretRefName(current);
    const secretState = await describeCredential(secretRef);
    const legacySecret = current.giteaClientSecret.trim();
    const legacyResolved = legacySecret === "" ? undefined : await resolveSecret(secretRef);
    return {
      providers,
      tools: TOOL_NAMES,
      callbackBase: callbackBase(current),
      storePath: storePath(),
      settings: {
        giteaBaseUrl: giteaBaseUrl(current),
        githubClientId: effectiveGithubClientId(current),
        giteaClientId: effectiveGiteaClientId(current),
        cloudflareClientId: effectiveCloudflareClientId(current),
        githubClientIdConfigured: effectiveGithubClientId(current) !== "",
        giteaClientIdConfigured: effectiveGiteaClientId(current) !== "",
        cloudflareClientIdConfigured: effectiveCloudflareClientId(current) !== "",
        giteaClientSecretConfigured: secretState.resolved,
        legacyGiteaClientSecretMatchesRef: legacySecret !== "" && legacyResolved === legacySecret,
        giteaCallbackOrigin: current.giteaCallbackOrigin,
        cloudflareCallbackOrigin: current.cloudflareCallbackOrigin,
        giteaCallbackStyle: current.giteaCallbackStyle,
        cloudflareCallbackStyle: current.cloudflareCallbackStyle,
        callback: {
          gitea: {
            origin: callbackBase(current, "gitea"),
            uri: callbackUrlFor(current, "gitea"),
            style: callbackStyleOf(current, "gitea"),
            configured: current.giteaCallbackOrigin.trim() !== "",
          },
          cloudflare: {
            origin: callbackBase(current, "cloudflare"),
            uri: callbackUrlFor(current, "cloudflare"),
            style: callbackStyleOf(current, "cloudflare"),
            configured: current.cloudflareCallbackOrigin.trim() !== "",
          },
        },
      },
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

  server.handle(connectorLoginStartRpc, async ({ provider, alias, redirectOrigin, callbackStyle }) => {
    const current = await values();
    forgetRefreshState(provider, aliasNameOf(current, provider, alias));
    if (provider === "github") {
      const clientId = effectiveGithubClientId(current);
      if (!clientId) return { mode: "error" as const, message: "Set the GitHub OAuth App client id first." };
      try {
        const start = await beginGithubWatch(current, alias);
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
      if (provider === "gitea") {
        const secretRef = clientSecretRefName(current);
        if ((await resolveSecret(secretRef)) === undefined) {
          return {
            mode: "error" as const,
            message: `The Gitea client secret reference ${secretRef} does not resolve. Store it in Paseo credentials, the environment, or a .env first.`,
          };
        }
      }
      await ensureCallbackServer(current.oauthPort, values);
      const redirectUri = redirectUriForAttempt(current, provider, redirectOrigin, callbackStyle);
      const { authorizeUrl } = beginRedirect(current, provider, redirectUri, alias);
      return { mode: "redirect" as const, authorizeUrl, redirectUri };
    } catch (error) {
      return { mode: "error" as const, message: error instanceof Error ? error.message : String(error) };
    }
  });

  server.handle(connectorLoginPollRpc, async ({ provider }) => {
    if (provider === "github") {
      const watch = watchStatus("github");
      if (!watch) return { status: "idle" as const, message: "No GitHub login is in progress.", login: null };
      return { status: watch.status, message: watch.message, login: watch.login };
    }
    const result = resultOf(provider);
    if (result) return { status: result.status, message: result.message, login: result.login };
    return { status: "pending" as const, message: "Waiting for the browser to come back…", login: null };
  });

  server.handle(connectorLoginCompleteRpc, async ({ provider, code, state }) => {
    if (provider === "github") {
      return { ok: false, message: "GitHub uses the device flow; poll it instead." };
    }
    const current = await values();
    return completeRedirect(current, provider, code.trim(), state ?? "");
  });

  server.handle(connectorSecretSetRpc, async ({ provider, secret }) => {
    if (provider !== "gitea") throw new Error("only the Gitea client secret is stored this way");
    const current = await values();
    const credentialRef = clientSecretRefName(current);
    await setSecret(credentialRef, secret);
    return { ok: true, credentialRef };
  });

  server.handle(connectorTestRpc, async ({ provider, alias }) => {
    const current = await values();
    return testConnection(current, provider, alias);
  });

  server.handle(connectorLogoutRpc, async ({ provider, alias }) => {
    abortProvider(provider);
    const current = await values();
    const target = aliasNameOf(current, provider, alias);
    forgetRefreshState(provider, target);
    const ref = refNameOf(current, provider, alias);
    if (ref !== "") await unsetSecret(ref);
    const refreshRef = refreshRefNameOf(current, provider, target);
    if (refreshRef !== "") await unsetSecret(refreshRef).catch(() => undefined);
    const state = ref === "" ? { resolved: false } : await describeCredential(ref);
    return {
      ok: true,
      message: state.resolved
        ? `Removed the stored value; ${ref} still resolves from an environment / .env layer.`
        : "Logged out — the stored credential and any pending login are gone.",
    };
  });

  // Run the one-time store migration and start the callback listener at plugin
  // load, not only when the first page/tool call arrives.
  void ensureReady();

  return () => {
    void stopCallbackServer();
  };
}
