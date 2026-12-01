/**
 * Connector operations — the shared implementation behind the agent tools and
 * the Connector page.
 *
 * Credentials are REFERENCE-only, exactly as in the DSH bundle: an alias names
 * a reference (`GITHUB_TOKEN`), and the value is resolved for the duration of
 * one request. Nothing here returns a token, a mask, a length, or a fragment.
 *
 * Read verbs are unrestricted. Write verbs mutate a remote and are marked
 * `WRITE ⚠` in the tool descriptions.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { AliasState, Liveness, ProviderState } from "../shared/contracts";
import { createCloudflare } from "./providers/cloudflare";
import type { ConnectorValues } from "../shared/settings";
import {
  DEFAULT_REFS,
  PROVIDERS,
  aliasNameOf,
  clientSecretRefName,
  describeCredential,
  isRefName,
  redact,
  refreshRefNameOf,
  refNameOf,
  requireRefName,
  resolveSecret,
  setSecret,
  type ProviderId,
} from "./credentials";

const LABELS: Record<ProviderId, string> = {
  github: "GitHub",
  gitea: "Gitea",
  cloudflare: "Cloudflare",
};

export type { ProviderId } from "./credentials";

export interface ResolvedProvider {
  id: ProviderId;
  token: string;
  login: string;
  apiBase: string;
  alias: string;
  credentialRef: string;
  projectDir?: string;
}

export const READ_ACTIONS = [
  "prs",
  "issues",
  "branches",
  "actions_logs",
  "commits",
  "blame",
  "pr_files",
  "pr_diff",
] as const;

export const WRITE_ACTIONS = [
  "comment",
  "edit_issue",
  "pull_comment",
  "create_branch",
  "run_dispatch",
  "run_cancel",
  "run_rerun",
  "delete_run",
  "delete_branch",
  "create_tag",
  "set_labels",
  "add_assignees",
  "issue_create",
  "issue_state",
  "pr_create",
  "pr_merge",
] as const;

export const CLOUDFLARE_READ_ACTIONS = [
  "zones",
  "dns_records",
  "waf_rules",
  "access_rules",
  "zone_settings",
  "ddos_overrides",
  "analytics",
  "security_events",
  "botnet_feed",
] as const;

export const CLOUDFLARE_WRITE_ACTIONS = [
  "dns_record_create",
  "dns_record_patch",
  "dns_record_delete",
  "waf_rule_set",
  "waf_rule_add",
  "waf_rule_patch",
  "waf_rule_delete",
  "access_rule_create",
  "access_rule_patch",
  "access_rule_delete",
  "zone_setting_edit",
  "ddos_override_set",
] as const;

export type RepoAction = (typeof READ_ACTIONS)[number] | (typeof WRITE_ACTIONS)[number];
export type CloudflareAction = (typeof CLOUDFLARE_READ_ACTIONS)[number] | (typeof CLOUDFLARE_WRITE_ACTIONS)[number];

export interface RepoActionInput {
  provider: ProviderId;
  alias?: string;
  owner?: string;
  repo?: string;
  action: RepoAction;
  number?: string;
  path?: string;
  title?: string;
  body?: string;
  state?: "open" | "closed" | "all";
  labels?: string[];
  assignees?: string[];
  method?: "merge" | "squash" | "rebase";
  limit?: number;
  ref?: string;
  runId?: string;
  workflow?: string;
  inputs?: Record<string, string>;
  branch?: string;
  from?: string;
  tag?: string;
  sha?: string;
  message?: string;
  head?: string;
  base?: string;
  commitTitle?: string;
  commitMessage?: string;
}

export interface FileActionInput {
  provider: ProviderId;
  alias?: string;
  owner: string;
  repo: string;
  action: "read_tree" | "read_file" | "put_file";
  path?: string;
  ref?: string;
  content?: string;
  message?: string;
  sha?: string;
  branch?: string;
}

export interface CloudflareInput {
  action: CloudflareAction;
  alias?: string;
  zone?: string;
  account?: string;
  scope?: "zone" | "account";
  page?: number;
  per_page?: number;
  type?: string;
  name?: string;
  content?: string;
  ttl?: number;
  proxied?: boolean;
  priority?: number;
  comment?: string;
  record_id?: string;
  /** Backward-compatible alias from the first Paseo port. */
  recordId?: string;
  phase?: string;
  ruleset_id?: string;
  rule_id?: string;
  rule?: Record<string, unknown>;
  rules?: Array<Record<string, unknown>>;
  description?: string;
  setting_id?: string;
  target?: "ip" | "ip_range" | "asn" | "country";
  rule_value?: string;
  mode?: "block" | "challenge" | "managed_challenge" | "js_challenge" | "whitelist";
  notes?: string;
  setting_value?: string;
  since?: string;
  until?: string;
  asn?: number;
  report?: "full_report" | "day_report";
  date?: string;
  httpManagedRulesetId?: string;
  overrides?: Record<string, unknown>;
  limit?: number;
}

function effectiveApiBase(values: ConnectorValues, provider: ProviderId): string {
  if (provider === "github") {
    return (values.github.apiBase || values.githubApiBase || "https://api.github.com").trim().replace(/\/$/, "");
  }
  if (provider === "cloudflare") {
    return (values.cloudflare.apiBase || values.cloudflareApiBase || "https://api.cloudflare.com")
      .trim()
      .replace(/\/$/, "");
  }
  return (values.gitea.apiBase || values.giteaBaseUrl)
    .trim()
    .replace(/\/$/, "")
    .replace(/\/api\/v1$/u, "");
}

export function giteaBaseUrl(values: ConnectorValues): string {
  return effectiveApiBase(values, "gitea");
}

export function defaultAliasOf(values: ConnectorValues, provider: ProviderId): string {
  return aliasNameOf(values, provider);
}

/**
 * Resolve one provider+alias from the reference store. Throws a typed
 * `CONNECTOR_NO_TOKEN` when the reference does not resolve.
 */
export async function resolveProvider(
  values: ConnectorValues,
  provider: ProviderId,
  alias?: string,
  projectDir?: string,
): Promise<ResolvedProvider> {
  const target = aliasNameOf(values, provider, alias);
  const credentialRef = requireRefName(values, provider, alias);
  if (provider === "gitea" && giteaBaseUrl(values) === "") {
    throw configError("Gitea base URL is not configured; set it on the Gitea card first.");
  }
  const token = await resolveSecret(credentialRef, projectDir);
  if (token === undefined) {
    const error = new Error(
      `credential reference ${credentialRef} does not resolve; store that credential in Paseo (or point alias "${target}" at another reference)`,
    );
    (error as Error & { code?: string }).code = "CONNECTOR_NO_TOKEN";
    throw error;
  }
  return {
    id: provider,
    token,
    login: "",
    apiBase: effectiveApiBase(values, provider),
    alias: target,
    credentialRef,
    projectDir,
  };
}

/** Backward-compatible helper for tools that only need a resolved provider. */
export async function requireProvider(
  values: ConnectorValues,
  provider: ProviderId,
  alias?: string,
  projectDir?: string,
): Promise<ResolvedProvider> {
  return resolveProvider(values, provider, alias, projectDir);
}

/* ------------------------------------------------------------- liveness */

/**
 * ONE refresh attempt for a rejected access token, for all three providers.
 * The refresh token is resolved from its own reference at call time; a new
 * access token (and rotated refresh token, when issued) is written back through
 * the same references. No value is returned to a caller other than the access
 * token that the next request needs.
 */
const refreshInFlight = new Map<string, Promise<string | undefined>>();
const refreshEpoch = new Map<string, number>();

/** Abandon any in-flight refresh for an alias (Logout). A late response will not write. */
export function forgetRefreshState(provider: ProviderId, alias: string): void {
  const key = `${provider}:${alias}`;
  refreshInFlight.delete(key);
  refreshEpoch.set(key, (refreshEpoch.get(key) ?? 0) + 1);
}

/**
 * ONE refresh per provider+alias, shared by concurrent 401s. Every provider
 * rotates the refresh token when it is used, so two parallel refreshes would
 * make the loser look like a refusal.
 */
function refreshAccessToken(
  values: ConnectorValues,
  provider: ResolvedProvider,
  projectDir?: string,
): Promise<string | undefined> {
  const key = `${provider.id}:${provider.alias}`;
  const existing = refreshInFlight.get(key);
  if (existing !== undefined) return existing;
  const attempt = refreshAccessTokenOnce(values, provider, projectDir ?? provider.projectDir);
  refreshInFlight.set(key, attempt);
  const release = () => {
    if (refreshInFlight.get(key) === attempt) refreshInFlight.delete(key);
  };
  attempt.then(release, release);
  return attempt;
}

async function refreshAccessTokenOnce(
  values: ConnectorValues,
  provider: ResolvedProvider,
  projectDir?: string,
): Promise<string | undefined> {
  const key = `${provider.id}:${provider.alias}`;
  const epoch = refreshEpoch.get(key) ?? 0;
  const refreshRef = refreshRefNameOf(values, provider.id, provider.alias);
  if (refreshRef === "") return undefined;
  const refreshToken = await resolveSecret(refreshRef, projectDir);
  if (refreshToken === undefined) return undefined;
  const accessRef = refNameOf(values, provider.id, provider.alias);
  if (accessRef === "") return undefined;

  const store = async (accessToken: string, nextRefresh: string | undefined): Promise<string | undefined> => {
    // A refresh that finished after Logout must not resurrect the credential.
    if ((refreshEpoch.get(key) ?? 0) !== epoch) return undefined;
    await setSecret(accessRef, accessToken);
    if (
      nextRefresh !== undefined &&
      nextRefresh !== "" &&
      refreshRef !== "" &&
      (refreshEpoch.get(key) ?? 0) === epoch
    ) {
      await setSecret(refreshRef, nextRefresh);
    }
    provider.token = accessToken;
    return accessToken;
  };

  try {
    if (provider.id === "github") {
      const clientId = (values.githubDeviceClientId || values.githubClientId).trim();
      if (clientId === "") return undefined;
      const secretRef = values.github.clientSecretRef;
      const clientSecret = isRefName(secretRef) ? await resolveSecret(secretRef, projectDir) : undefined;
      const response = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
        }),
        signal: signalTimeout(values.requestTimeoutMs),
      });
      const body = (await response.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
      };
      if (!response.ok || !body.access_token) return undefined;
      return await store(body.access_token, body.refresh_token);
    }

    if (provider.id === "gitea") {
      const clientId = (values.giteaOAuthClientId || values.giteaClientId).trim();
      if (clientId === "") return undefined;
      const clientSecret = await resolveSecret(clientSecretRefName(values), projectDir);
      if (clientSecret === undefined) return undefined;
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
      });
      const response = await fetch(`${giteaBaseUrl(values)}/login/oauth/access_token`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: signalTimeout(values.requestTimeoutMs),
      });
      const parsed = (await response.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
      };
      if (!response.ok || !parsed.access_token) return undefined;
      return await store(parsed.access_token, parsed.refresh_token);
    }

    const clientId = (values.cloudflareOAuthClientId || values.cloudflareClientId).trim();
    if (clientId === "") return undefined;
    const origin = (values.cloudflare.oauthBase || "https://dash.cloudflare.com").trim().replace(/\/$/, "");
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
    });
    const response = await fetch(`${origin}/oauth2/token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: signalTimeout(values.requestTimeoutMs),
    });
    const parsed = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
    };
    if (!response.ok || !parsed.access_token) return undefined;
    return await store(parsed.access_token, parsed.refresh_token);
  } catch {
    return undefined;
  }
}

/**
 * One cheap authenticated read per provider. A dead token must never read as
 * healthy just because its reference resolves.
 */
export async function probeToken(
  values: ConnectorValues,
  provider: ProviderId,
  alias?: string,
  projectDir?: string,
): Promise<Liveness> {
  let resolved: ResolvedProvider;
  try {
    resolved = await resolveProvider(values, provider, alias, projectDir);
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
  return tokenLiveness(resolved, values);
}

/** One real authenticated call, used by "Test connection". Never echoes a token. */
export async function testConnection(
  values: ConnectorValues,
  provider: ProviderId,
  alias?: string,
  projectDir?: string,
): Promise<{ ok: boolean; message: string }> {
  try {
    const resolved = await resolveProvider(values, provider, alias, projectDir);
    if (provider === "github") {
      const me = await callJson<{ login?: string; name?: string }>(resolved, "/user", {}, values);
      return { ok: true, message: `GitHub: OK — signed in as @${me.login ?? me.name ?? "unknown"}` };
    }
    if (provider === "gitea") {
      const me = await callGitea<{ login?: string; full_name?: string }>(resolved, "/user", {}, values);
      return { ok: true, message: `Gitea: OK — signed in as @${me.login ?? me.full_name ?? "unknown"}` };
    }
    const me = await callCloudflare<{ email?: string; username?: string; id?: string }>(resolved, "/user", {}, values);
    const who = me.email ?? me.username ?? (me.id === undefined ? "" : `user ${me.id}`);
    return { ok: true, message: `Cloudflare: OK — verified${who === "" ? "" : ` (${who})`}` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function tokenLiveness(provider: ResolvedProvider, values: ConnectorValues): Promise<Liveness> {
  try {
    if (provider.id === "github") {
      const me = await callJson<{ login?: string }>(provider, "/user", { timeoutMs: 6_000, allowRefresh: false }, values);
      return { state: "live", ...(typeof me.login === "string" ? { login: me.login } : {}) };
    }
    if (provider.id === "gitea") {
      const me = await callGitea<{ login?: string }>(provider, "/user", { allowRefresh: false }, values);
      return { state: "live", ...(typeof me.login === "string" ? { login: me.login } : {}) };
    }
    const me = await callCloudflare<{ email?: string; username?: string }>(provider, "/user", { allowRefresh: false }, values);
    const login = me.email ?? me.username;
    return { state: "live", ...(typeof login === "string" ? { login } : {}) };
  } catch (error) {
    const status = (error as Error & { status?: number }).status;
    if (status === 401) return { state: "expired", reason: "the provider rejected this token" };
    return { state: "unreachable", reason: error instanceof Error ? error.message : String(error) };
  }
}

/* ---------------------------------------------------------- provider state */

export async function providerStates(
  values: ConnectorValues,
  options: { probe?: boolean; provider?: ProviderId; alias?: string; projectDir?: string } = {},
): Promise<ProviderState[]> {
  const names = options.provider ? [options.provider] : [...PROVIDERS];
  const rows: ProviderState[] = [];
  for (const provider of names) {
    const section = values[provider] ?? {};
    const defaultAlias = section.defaultAlias?.trim() || "default";
    const aliasEntries: Array<{ alias: string; credentialRef: string }> = [];
    const defaultRef = isRefName(section.credentialRef) ? section.credentialRef : DEFAULT_REFS[provider];
    aliasEntries.push({ alias: defaultAlias, credentialRef: defaultRef });
    for (const [alias, ref] of Object.entries(section.aliases ?? {})) {
      if (alias === defaultAlias) continue;
      aliasEntries.push({ alias, credentialRef: isRefName(ref) ? ref : "" });
    }
    const wanted = options.alias === undefined
      ? aliasEntries
      : aliasEntries.filter((entry) => entry.alias === options.alias);

    const aliases: AliasState[] = [];
    for (const entry of wanted) {
      const state = entry.credentialRef === ""
        ? { credentialRef: "", resolved: false }
        : await describeCredential(entry.credentialRef, options.projectDir);
      const refreshRef = refreshRefNameOf(values, provider, entry.alias);
      const refreshState = refreshRef === "" ? undefined : await describeCredential(refreshRef, options.projectDir);
      const liveness = options.probe === true && state.resolved
        ? await probeToken(values, provider, entry.alias, options.projectDir)
        : null;
      aliases.push({
        alias: entry.alias,
        credentialRef: state.credentialRef,
        resolved: state.resolved,
        source: state.source ?? null,
        refreshCredentialRef: refreshRef,
        refreshResolved: refreshState?.resolved === true,
        liveness,
      });
    }

    const defaultRow = aliases.find((row) => row.alias === defaultAlias) ?? aliases[0];
    const connected = aliases.some((row) => row.resolved);
    const login = aliases
      .map((row) => row.liveness?.login)
      .find((value): value is string => typeof value === "string" && value !== "") ?? null;
    const needsBase = provider === "gitea" && giteaBaseUrl(values) === "";
    rows.push({
      id: provider,
      label: LABELS[provider],
      connected: connected && !(needsBase && provider === "gitea"),
      login,
      detail: needsBase && connected ? "Set the Gitea base URL" : null,
      credentialRef: defaultRow?.credentialRef ?? DEFAULT_REFS[provider],
      autoRenew: defaultRow?.refreshResolved === true,
      storedAt: defaultRow?.source ?? "file",
      source: defaultRow?.source ?? null,
      defaultAlias,
      aliases,
      baseUrl: provider === "gitea" ? giteaBaseUrl(values) : null,
    });
  }
  return rows;
}

/* ------------------------------------------------------------------ HTTP */

interface CallOptions extends RequestInit {
  timeoutMs?: number;
  allowRefresh?: boolean;
  retried?: boolean;
}

/** Node exposes AbortSignal.timeout; the ambient DOM type in this project does not. */
function signalTimeout(ms: number): AbortSignal {
  return (AbortSignal as unknown as { timeout(milliseconds: number): AbortSignal }).timeout(ms);
}

function headersFor(provider: ResolvedProvider, init?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "paseo-connector-plugin",
    ...(init ?? {}),
  };
  headers.Authorization = provider.id === "cloudflare" ? `Bearer ${provider.token}` : `token ${provider.token}`;
  return headers;
}

async function parseResponse<T>(provider: ResolvedProvider, response: Response, text: string): Promise<T> {
  if (!response.ok) {
    const error = new Error(
      `${provider.id} ${response.status} ${response.statusText}: ${redact(text.slice(0, 500), provider.token)}`,
    ) as Error & { status?: number; code?: string };
    error.status = response.status;
    error.code = "CONNECTOR_PROVIDER_ERROR";
    throw error;
  }
  if (text.length === 0) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { raw: text } as T;
  }
}

async function callJson<T>(
  provider: ResolvedProvider,
  pathname: string,
  init: CallOptions = {},
  values?: ConnectorValues,
): Promise<T> {
  const timeoutMs = init.timeoutMs ?? values?.requestTimeoutMs ?? 20_000;
  const { timeoutMs: _ignored, allowRefresh = true, retried = false, ...requestInit } = init;
  const response = await fetch(`${provider.apiBase}${pathname}`, {
    ...requestInit,
    headers: headersFor(provider, requestInit.headers as Record<string, string> | undefined),
    signal: signalTimeout(timeoutMs),
  });
  if (response.status === 401 && !retried && allowRefresh && values !== undefined) {
    await response.text().catch(() => undefined);
    const renewed = await refreshAccessToken(values, provider);
    if (renewed !== undefined) return callJson<T>(provider, pathname, { ...init, retried: true }, values);
  }
  const text = await response.text();
  return parseResponse<T>(provider, response, text);
}

async function callText(
  provider: ResolvedProvider,
  pathname: string,
  init: CallOptions = {},
  values?: ConnectorValues,
): Promise<string> {
  const timeoutMs = init.timeoutMs ?? values?.requestTimeoutMs ?? 20_000;
  const { timeoutMs: _ignored, allowRefresh = true, retried = false, ...requestInit } = init;
  const response = await fetch(`${provider.apiBase}${pathname}`, {
    ...requestInit,
    headers: headersFor(provider, requestInit.headers as Record<string, string> | undefined),
    signal: signalTimeout(timeoutMs),
  });
  if (response.status === 401 && !retried && allowRefresh && values !== undefined) {
    await response.text().catch(() => undefined);
    const renewed = await refreshAccessToken(values, provider);
    if (renewed !== undefined) return callText(provider, pathname, { ...init, retried: true }, values);
  }
  const text = await response.text();
  if (!response.ok) {
    const error = new Error(`${provider.id} ${response.status} ${response.statusText}: ${redact(text.slice(0, 500), provider.token)}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return text;
}

function giteaApi(provider: ResolvedProvider): string {
  return `${provider.apiBase.replace(/\/$/, "")}/api/v1`;
}

async function callGitea<T>(
  provider: ResolvedProvider,
  pathname: string,
  init: CallOptions = {},
  values?: ConnectorValues,
): Promise<T> {
  const timeoutMs = init.timeoutMs ?? values?.requestTimeoutMs ?? 20_000;
  const { timeoutMs: _ignored, allowRefresh = true, retried = false, ...requestInit } = init;
  const response = await fetch(`${giteaApi(provider)}${pathname}`, {
    ...requestInit,
    headers: {
      Accept: "application/json",
      Authorization: `token ${provider.token}`,
      "User-Agent": "paseo-connector-plugin",
      ...(requestInit.headers as Record<string, string> | undefined),
    },
    signal: signalTimeout(timeoutMs),
  });
  if (response.status === 401 && !retried && allowRefresh && values !== undefined) {
    await response.text().catch(() => undefined);
    const renewed = await refreshAccessToken(values, provider);
    if (renewed !== undefined) return callGitea<T>(provider, pathname, { ...init, retried: true }, values);
  }
  const text = await response.text();
  return parseResponse<T>(provider, response, text);
}

interface CloudflareEnvelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
}

async function callCloudflare<T>(
  provider: ResolvedProvider,
  pathname: string,
  init: CallOptions = {},
  values?: ConnectorValues,
): Promise<T> {
  const envelope = await callJson<CloudflareEnvelope<T>>(provider, `/client/v4${pathname}`, init, values);
  if (envelope.success === false) {
    const detail = (envelope.errors ?? [])
      .map((entry) => `${entry.code ?? ""} ${entry.message ?? ""}`.trim())
      .filter((entry) => entry !== "")
      .join("; ");
    const error = new Error(`cloudflare: ${detail || "request refused"}`) as Error & { code?: string };
    error.code = "CONNECTOR_PROVIDER_ERROR";
    throw error;
  }
  return (envelope.result ?? ({} as T)) as T;
}

/* ------------------------------------------------------------- GitHub */

export interface RepoSummary {
  full_name: string;
  private: boolean;
  default_branch: string;
  pushed_at: string | null;
}

export async function listRepos(
  provider: ResolvedProvider,
  options: { limit?: number; visibility?: "all" | "public" | "private"; values?: ConnectorValues } = {},
): Promise<{ repos: RepoSummary[] }> {
  if (provider.id === "cloudflare") {
    const api = cloudflareApi(provider, options.values);
    const accounts = await api.listAccounts(provider.token);
    const repos: RepoSummary[] = [];
    for (const account of accounts.slice(0, 5)) {
      const projects = await api.listPagesProjects(provider.token, account.id);
      for (const project of projects) {
        repos.push({
          full_name: `${account.name}/${project.name}`,
          private: true,
          default_branch: project.productionBranch ?? "",
          pushed_at: project.createdOn ?? null,
        });
      }
    }
    return { repos };
  }
  if (provider.id === "gitea") return giteaListRepos(provider, options);
  const limit = clampLimit(options.limit ?? 30);
  const raw = await callJson<RepoSummary[]>(
    provider,
    `/user/repos?per_page=${limit}&sort=pushed&visibility=${options.visibility ?? "all"}`,
    {},
    options.values,
  );
  return {
    repos: raw.map((repo) => ({
      full_name: repo.full_name,
      private: repo.private,
      default_branch: repo.default_branch,
      pushed_at: repo.pushed_at,
    })),
  };
}

export async function repoAction(
  provider: ResolvedProvider,
  input: RepoActionInput,
  values?: ConnectorValues,
): Promise<unknown> {
  if (provider.id === "gitea") return giteaRepoAction(provider, input, values);
  if (provider.id === "cloudflare") {
    // The one Cloudflare verb in this family is actions_logs, which lists Pages
    // deployments. Everything else is a GitHub/Gitea repository verb.
    if (input.action !== "actions_logs") {
      throw configError(`Cloudflare has no repository action "${input.action}"`);
    }
    const account = requirePart(input.owner, "account");
    const project = requirePart(input.repo, "Pages project");
    const items = await cloudflareApi(provider, values).listDeployments(provider.token, account, project);
    return {
      ok: true,
      provider: "cloudflare",
      alias: provider.alias,
      action: input.action,
      owner: account,
      repo: project,
      count: items.length,
      items,
    };
  }
  const owner = requirePart(input.owner, "owner");
  const repo = requirePart(input.repo, "repo");
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const limit = clampLimit(input.limit ?? 20);

  switch (input.action) {
    case "prs":
      return callJson(provider, `${base}/pulls?state=${input.state ?? "open"}&per_page=${limit}`, {}, values);
    case "issues": {
      const rows = await callJson<Array<{ pull_request?: unknown }>>(
        provider,
        `${base}/issues?state=${input.state ?? "open"}&per_page=${limit}`,
        {},
        values,
      );
      return rows.filter((row) => row.pull_request === undefined);
    }
    case "branches":
      return callJson(provider, `${base}/branches?per_page=${limit}`, {}, values);
    case "commits": {
      const query = new URLSearchParams({ per_page: String(limit) });
      if (input.path) query.set("path", input.path);
      if (input.ref) query.set("sha", input.ref);
      return callJson(provider, `${base}/commits?${query.toString()}`, {}, values);
    }
    case "actions_logs": {
      if (input.runId) {
        return callJson(provider, `${base}/actions/runs/${encodeURIComponent(input.runId)}/jobs?per_page=${limit}`, {}, values);
      }
      return callJson(provider, `${base}/actions/runs?per_page=${limit}`, {}, values);
    }
    case "pr_files": {
      requireNumber(input.number);
      return callJson(provider, `${base}/pulls/${input.number}/files?per_page=${limit}`, {}, values);
    }
    case "pr_diff": {
      requireNumber(input.number);
      const text = await callText(provider, `${base}/pulls/${input.number}`, {
        headers: { Accept: "application/vnd.github.v3.diff" },
      }, values);
      return { supported: true, text: text.slice(0, values?.outputLimit ?? 8000), truncated: text.length > (values?.outputLimit ?? 8000) };
    }
    case "blame":
      // GitHub publishes no blame API. The DSH connector reports that fact
      // rather than fabricating an approximation from commit history.
      return {
        supported: false,
        reason: "GitHub publishes no blame API",
        path: requirePath(input.path),
        count: 0,
        items: [],
      };
    case "comment": {
      requireNumber(input.number);
      return callJson(provider, `${base}/issues/${input.number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: requireBody(input.body) }),
      }, values);
    }
    case "pull_comment": {
      requireNumber(input.number);
      return callJson(provider, `${base}/issues/${input.number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: requireBody(input.body) }),
      }, values);
    }
    case "edit_issue": {
      requireNumber(input.number);
      return callJson(provider, `${base}/issues/${input.number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(issuePatch(input)),
      }, values);
    }
    case "issue_create": {
      const title = requireTitle(input.title);
      return callJson(provider, `${base}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          body: input.body ?? "",
          ...(input.labels === undefined ? {} : { labels: input.labels }),
          ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
        }),
      }, values);
    }
    case "issue_state": {
      requireNumber(input.number);
      if (input.state !== "open" && input.state !== "closed") {
        throw configError("issue_state needs state: open or closed");
      }
      return callJson(provider, `${base}/issues/${input.number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: input.state }),
      }, values);
    }
    case "add_assignees": {
      requireNumber(input.number);
      const assignees = input.assignees ?? [];
      if (assignees.length === 0) throw configError("add_assignees needs at least one login");
      return callJson(provider, `${base}/issues/${input.number}/assignees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignees }),
      }, values);
    }
    case "set_labels": {
      requireNumber(input.number);
      return callJson(provider, `${base}/issues/${input.number}/labels`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: input.labels ?? [] }),
      }, values);
    }
    case "create_branch": {
      const branch = requirePart(input.branch, "branch");
      const from = input.from || (await githubDefaultBranch(provider, owner, repo, values));
      const sha = /^[0-9a-f]{40}$/iu.test(from)
        ? from
        : await githubRefSha(provider, owner, repo, from, values);
      return callJson(provider, `${base}/git/refs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: `refs/heads/${branch}`, sha }),
      }, values);
    }
    case "delete_branch": {
      const branch = requirePart(input.branch, "branch");
      return callJson(provider, `${base}/git/refs/heads/${encodeURIComponent(branch)}`, { method: "DELETE" }, values);
    }
    case "create_tag": {
      const tag = requirePart(input.tag, "tag");
      const target = requirePart(input.sha, "sha (a tag needs a commit to point at)");
      if (input.message) {
        const sha = /^[0-9a-f]{40}$/iu.test(target)
          ? target
          : await githubRefSha(provider, owner, repo, target, values);
        const me = await callJson<{ name?: string; email?: string; login?: string }>(provider, "/user", {}, values);
        const tagger = {
          name: me.name ?? me.login ?? "paseo-connector",
          email: me.email ?? "paseo-connector@users.noreply.github.com",
          date: new Date().toISOString(),
        };
        return callJson(provider, `${base}/git/tags`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tag, message: input.message, object: sha, type: "commit", tagger }),
        }, values);
      }
      const sha = /^[0-9a-f]{40}$/iu.test(target)
        ? target
        : await githubRefSha(provider, owner, repo, target, values);
      return callJson(provider, `${base}/git/refs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: `refs/tags/${tag}`, sha }),
      }, values);
    }
    case "run_dispatch": {
      const workflow = requirePart(input.workflow, "workflow");
      return callJson(provider, `${base}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: requirePart(input.ref, "ref"), inputs: input.inputs ?? {} }),
      }, values);
    }
    case "run_cancel":
      requireRun(input.runId);
      return callJson(provider, `${base}/actions/runs/${input.runId}/cancel`, { method: "POST" }, values);
    case "run_rerun":
      requireRun(input.runId);
      return callJson(provider, `${base}/actions/runs/${input.runId}/rerun`, { method: "POST" }, values);
    case "delete_run":
      requireRun(input.runId);
      return callJson(provider, `${base}/actions/runs/${input.runId}`, { method: "DELETE" }, values);
    case "pr_create": {
      const title = requireTitle(input.title);
      return callJson(provider, `${base}/pulls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          body: input.body ?? "",
          head: requirePart(input.head ?? input.path, "head"),
          base: requirePart(input.base, "base"),
        }),
      }, values);
    }
    case "pr_merge": {
      requireNumber(input.number);
      return callJson(provider, `${base}/pulls/${input.number}/merge`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          merge_method: input.method ?? "merge",
          ...(input.commitTitle === undefined ? {} : { commit_title: input.commitTitle }),
          ...(input.commitMessage === undefined ? {} : { commit_message: input.commitMessage }),
        }),
      }, values);
    }
    default:
      throw configError(`unsupported action: ${String((input as { action?: string }).action)}`);
  }
}

function issuePatch(input: RepoActionInput): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (input.title !== undefined) patch.title = requireTitle(input.title);
  if (input.body !== undefined) patch.body = input.body;
  if (input.state === "open" || input.state === "closed") patch.state = input.state;
  if (input.labels !== undefined) patch.labels = input.labels;
  if (input.assignees !== undefined) patch.assignees = input.assignees;
  if (Object.keys(patch).length === 0) throw configError("edit_issue needs at least one field to change");
  return patch;
}

async function githubDefaultBranch(
  provider: ResolvedProvider,
  owner: string,
  repo: string,
  values?: ConnectorValues,
): Promise<string> {
  const info = await callJson<{ default_branch?: string }>(
    provider,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    {},
    values,
  );
  return requirePart(info.default_branch, "repository default branch");
}

async function githubRefSha(
  provider: ResolvedProvider,
  owner: string,
  repo: string,
  ref: string,
  values?: ConnectorValues,
): Promise<string> {
  const info = await callJson<{ object?: { sha?: string } }>(
    provider,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/ref/heads/${encodePath(ref)}`,
    {},
    values,
  );
  return requirePart(info.object?.sha, "branch sha");
}

/* ---------------------------------------------------------------- files */

export async function readFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; ref?: string },
  values?: ConnectorValues,
): Promise<{ path: string; content: string; sha: string }> {
  if (provider.id === "cloudflare") throw configError("Cloudflare has no repository files");
  if (provider.id === "gitea") return giteaReadFile(provider, input, values);
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  const raw = await callJson<{ content?: string; encoding?: string; sha: string }>(
    provider,
    `/repos/${input.owner}/${input.repo}/contents/${encodePath(input.path)}${query}`,
    {},
    values,
  );
  const content = raw.encoding === "base64" && raw.content ? Buffer.from(raw.content, "base64").toString("utf8") : "";
  return { path: input.path, content, sha: raw.sha };
}

export async function readTree(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path?: string; ref?: string },
  values?: ConnectorValues,
): Promise<unknown> {
  if (provider.id === "cloudflare") throw configError("Cloudflare has no repository files");
  if (provider.id === "gitea") return giteaReadTree(provider, input, values);
  const ref = input.ref || (await githubDefaultBranch(provider, input.owner, input.repo, values));
  const raw = await callJson<{
    tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
    truncated?: boolean;
  }>(
    provider,
    `/repos/${input.owner}/${input.repo}/git/trees/${encodePath(ref)}?recursive=1`,
    {},
    values,
  );
  const prefix = (input.path ?? "").replace(/^\/+|\/+$/gu, "");
  const items = (raw.tree ?? [])
    .filter((entry) => typeof entry.path === "string")
    .filter((entry) => prefix === "" || entry.path === prefix || entry.path?.startsWith(`${prefix}/`))
    .map((entry) => ({
      path: entry.path ?? "",
      type: entry.type === "tree" ? "tree" : "file",
      ...(entry.size === undefined ? {} : { size: entry.size }),
      sha: entry.sha ?? "",
    }));
  return {
    ref,
    path: prefix === "" ? "/" : prefix,
    count: items.length,
    items,
    truncated: raw.truncated === true,
  };
}

export async function putFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; content: string; message: string; sha?: string; branch?: string },
  values?: ConnectorValues,
): Promise<unknown> {
  if (provider.id === "cloudflare") throw configError("Cloudflare has no repository files");
  if (provider.id === "gitea") return giteaPutFile(provider, input, values);
  if (!input.message.trim()) throw configError("put_file needs a commit message");
  if (!input.branch?.trim()) throw configError("put_file needs a branch");
  const payload: Record<string, unknown> = {
    message: input.message,
    content: Buffer.from(input.content, "utf8").toString("base64"),
  };
  if (input.sha) payload.sha = input.sha;
  if (input.branch) payload.branch = input.branch;
  return callJson(provider, `/repos/${input.owner}/${input.repo}/contents/${encodePath(input.path)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, values);
}

/* ------------------------------------------------------------- Cloudflare */

const CF_DDOS_PHASE = "ddos_l7";

const CLOUDFLARE_ACTION_SCOPES: Record<string, string[]> = {
  zones: ["zone.read"],
  dns_records: ["dns.read"],
  dns_record_create: ["dns.write"],
  dns_record_patch: ["dns.write"],
  dns_record_delete: ["dns.write"],
  waf_rules: ["zone-waf.read"],
  waf_rule_set: ["zone-waf.write"],
  waf_rule_add: ["zone-waf.write"],
  waf_rule_patch: ["zone-waf.write"],
  waf_rule_delete: ["zone-waf.write"],
  access_rules: ["account-firewall-access-rules.read"],
  access_rule_create: ["account-firewall-access-rules.write"],
  access_rule_patch: ["account-firewall-access-rules.write"],
  access_rule_delete: ["account-firewall-access-rules.write"],
  zone_settings: ["zone-settings.read"],
  zone_setting_edit: ["zone-settings.write"],
  ddos_overrides: ["ddos-protection.read", "http-ddos-managed-ruleset.read"],
  ddos_override_set: ["ddos-protection.read", "http-ddos-managed-ruleset.read", "http-ddos-managed-ruleset.write"],
  analytics: ["analytics.read"],
  security_events: ["analytics.read"],
  botnet_feed: ["ddos-botnet-feed.read"],
};

function cloudflareApi(provider: ResolvedProvider, values?: ConnectorValues) {
  const timeoutMs = values?.requestTimeoutMs ?? 20_000;
  let accessToken = provider.token;
  let refreshed = false;
  const read = async (url: string, init: Record<string, unknown>) => {
    const headers = {
      ...((init.headers as Record<string, string> | undefined) ?? {}),
      authorization: `Bearer ${accessToken}`,
    };
    let response = await fetch(url, { ...init, headers, signal: signalTimeout(timeoutMs) } as RequestInit);
    if (response.status === 401 && !refreshed && values !== undefined) {
      await response.text().catch(() => undefined);
      const renewed = await refreshAccessToken(values, provider);
      if (renewed !== undefined) {
        refreshed = true;
        accessToken = renewed;
        response = await fetch(url, {
          ...init,
          headers: { ...headers, authorization: `Bearer ${accessToken}` },
          signal: signalTimeout(timeoutMs),
        } as RequestInit);
      }
    }
    return response;
  };
  return createCloudflare({
    apiBase: provider.apiBase,
    request: async (url: string, init: Record<string, unknown> = {}) => {
      const response = await read(url, init);
      const text = await response.text();
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      return { ok: response.ok, status: response.status, statusText: response.statusText, headers, json, text };
    },
    runWrangler: async () => {
      throw configError("wrangler deploy is not available from the Paseo connector; use the Cloudflare dashboard or the CLI");
    },
  });
}

function buildCloudflareAnalyticsQuery({ since, until, limit = 10 }: { since?: string; until?: string; limit?: number } = {}) {
  const iso = (value: string | undefined, label: string) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "" || Number.isNaN(Date.parse(text))) throw configError(`${label} must be an ISO-8601 timestamp`);
    return new Date(text).toISOString();
  };
  const size = Number(limit ?? 10);
  if (!Number.isInteger(size) || size < 1 || size > 1000) throw configError("limit must be an integer between 1 and 1000");
  const query = [
    "query ConnectorZoneAnalytics($zoneTag: String!, $since: Time!, $until: Time!, $limit: Int!) {",
    "  viewer {",
    "    zones(filter: { zoneTag: $zoneTag }) {",
    "      httpRequestsAdaptiveGroups(limit: $limit, filter: { datetime_geq: $since, datetime_leq: $until }) {",
    "        count",
    "        dimensions { edgeResponseStatus }",
    "      }",
    "      firewallEventsAdaptiveGroups(limit: $limit, filter: { datetime_geq: $since, datetime_leq: $until }) {",
    "        count",
    "        dimensions { action }",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n");
  return { query, variables: { since: iso(since, "since"), until: iso(until, "until"), limit: size } };
}

function buildCloudflareSecurityEventsQuery({ since, until, limit = 100 }: { since?: string; until?: string; limit?: number } = {}) {
  const iso = (value: string | undefined, label: string) => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text === "" || Number.isNaN(Date.parse(text))) throw configError(`${label} must be an ISO-8601 timestamp`);
    return new Date(text).toISOString();
  };
  const size = Number(limit ?? 100);
  if (!Number.isInteger(size) || size < 1 || size > 100) {
    throw configError("limit must be an integer between 1 and 100 for security events");
  }
  const query = [
    "query ConnectorSecurityEvents($zoneTag: String!, $since: Time!, $until: Time!, $limit: Int!) {",
    "  viewer {",
    "    zones(filter: { zoneTag: $zoneTag }) {",
    "      firewallEventsAdaptive(filter: { datetime_geq: $since, datetime_leq: $until }, limit: $limit, orderBy: [datetime_DESC]) {",
    "        action",
    "        clientIP",
    "        clientRequestHTTPHost",
    "        clientRequestPath",
    "        ruleId",
    "        source",
    "        datetime",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n");
  return { query, variables: { since: iso(since, "since"), until: iso(until, "until"), limit: size } };
}

function cfAsn(value: number | undefined): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 4294967295) {
    throw configError("asn must be an integer between 1 and 4294967295");
  }
  return number;
}

function cfDate(value: string | undefined): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw configError("date must be a calendar day written YYYY-MM-DD (required for day_report)");
  }
  return text;
}

function cfBotnetReport(value: string | undefined): "full_report" | "day_report" {
  const text = typeof value === "string" && value.trim() !== "" ? value.trim() : "full_report";
  if (text !== "full_report" && text !== "day_report") {
    throw configError("report must be full_report or day_report");
  }
  return text;
}

function cfOverrides(value: Record<string, unknown> | undefined): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length === 0) {
    throw configError("overrides must be a non-empty object, e.g. {rules:[{id,enabled,action}]} or {enabled:true}");
  }
  return value;
}

async function resolveAccessRuleTarget(
  api: ReturnType<typeof createCloudflare>,
  token: string,
  input: CloudflareInput,
): Promise<{ requestedScope: "zone" | "account"; account: string; zone: string }> {
  const requestedScope = input.scope === "account" ? "account" : "zone";
  if (requestedScope === "account") {
    return { requestedScope, account: cfId(input.account, "account"), zone: input.zone?.trim() ?? "" };
  }
  const zone = cfId(input.zone, "zone");
  const explicit = input.account?.trim() ?? "";
  const account = explicit === "" ? await api.zoneAccountId(token, zone) : cfId(explicit, "account");
  return { requestedScope, account, zone };
}

export async function cloudflare(
  provider: ResolvedProvider,
  input: CloudflareInput,
  values?: ConnectorValues,
): Promise<unknown> {
  const api = cloudflareApi(provider, values);
  const token = provider.token;
  const action = input.action;
  const allowed = new Set<string>([...CLOUDFLARE_READ_ACTIONS, ...CLOUDFLARE_WRITE_ACTIONS]);
  if (!allowed.has(action)) throw configError(`unsupported cloudflare action: ${String(action)}`);
  const base = {
    ok: true,
    provider: "cloudflare",
    alias: provider.alias,
    action,
    requiredScopes: [...(CLOUDFLARE_ACTION_SCOPES[action] ?? [])],
  };
  const page = Math.min(Math.max(Math.trunc(input.page ?? 1) || 1, 1), 10_000);
  const perPage = Math.min(Math.max(Math.trunc(input.per_page ?? input.limit ?? 100) || 100, 1), 100);

  switch (action) {
    case "zones": {
      const items = await api.listZones(token, { page, perPage });
      return { ...base, count: items.length, items };
    }
    case "dns_records": {
      const zone = cfId(input.zone, "zone");
      const items = await api.listDnsRecords(token, zone, {
        ...(input.type ? { type: input.type.toUpperCase() } : {}),
        ...(input.name ? { name: input.name } : {}),
        page,
        perPage,
      });
      return {
        ...base,
        zone,
        count: items.length,
        items,
        ttlSemantics: "ttl 1 = automatic; otherwise 60-86400 seconds. proxied is valid only for A/AAAA/CNAME.",
      };
    }
    case "waf_rules": {
      const zone = cfId(input.zone, "zone");
      const phase = input.phase?.trim() ?? "";
      if (phase === "") {
        const items = await api.listRulesets(token, zone);
        return { ...base, zone, count: items.length, items };
      }
      const ruleset = await api.getPhaseEntrypoint(token, zone, phase);
      return { ...base, zone, phase, ruleset };
    }
    case "access_rules": {
      const target = await resolveAccessRuleTarget(api, token, input);
      const items = await api.listAccessRules(token, target.account, { page, perPage });
      return {
        ...base,
        scope: target.requestedScope,
        route: "account",
        owner: target.account,
        ...(target.zone === "" ? {} : { zone: target.zone }),
        count: items.length,
        items,
        note: "account-scope OAuth governs access rules; the list is account-wide",
      };
    }
    case "zone_settings": {
      const zone = cfId(input.zone, "zone");
      const setting = input.setting_id?.trim() ?? "";
      if (setting !== "") {
        const item = await api.getZoneSetting(token, zone, setting);
        return { ...base, zone, setting: item };
      }
      const items = await api.listZoneSettings(token, zone);
      return { ...base, zone, count: items.length, items };
    }
    case "ddos_overrides": {
      const zone = cfId(input.zone, "zone");
      try {
        const ruleset = await api.getPhaseEntrypoint(token, zone, CF_DDOS_PHASE);
        return {
          ...base,
          zone,
          ruleset,
          defaultsActive: false,
          semantics: "ddos_l7 entry point holds OVERRIDE rules only; the managed ruleset is not editable from here.",
        };
      } catch (error) {
        if ((error as { status?: number }).status === 404) {
          return {
            ...base,
            zone,
            ruleset: null,
            defaultsActive: true,
            count: 0,
            rules: [],
            note: "ddos_l7: defaults active (no overrides configured)",
            semantics: "ddos_l7 entry point holds OVERRIDE rules only; the managed ruleset is not editable from here.",
          };
        }
        throw error;
      }
    }
    case "analytics": {
      const zone = cfId(input.zone, "zone");
      const { query, variables } = buildCloudflareAnalyticsQuery({
        since: input.since,
        until: input.until,
        limit: input.limit ?? 10,
      });
      const data = await api.graphql(token, query, { zoneTag: zone, ...variables });
      return { ...base, zone, query, data };
    }
    case "security_events": {
      const zone = cfId(input.zone, "zone");
      const { query, variables } = buildCloudflareSecurityEventsQuery({
        since: input.since,
        until: input.until,
        limit: input.limit ?? 100,
      });
      const data = await api.graphql(token, query, { zoneTag: zone, ...variables });
      const events = data?.viewer?.zones?.[0]?.firewallEventsAdaptive ?? [];
      return {
        ...base,
        zone,
        count: events.length,
        events,
        query,
        semantics:
          "Analytics Read (analytics.read) gates both HTTP analytics and security events on the queried zone; the account-level variant is never requested.",
      };
    }
    case "botnet_feed": {
      const account = cfId(input.account, "account");
      const asn = cfAsn(input.asn);
      const report = cfBotnetReport(input.report);
      const date = report === "day_report" ? cfDate(input.date) : "";
      try {
        const feed = await api.getBotnetFeed(token, account, asn, report, date);
        return {
          ...base,
          account,
          asn,
          report,
          ...(date === "" ? {} : { date }),
          supported: true,
          feed,
        };
      } catch (error) {
        if ((error as { status?: number }).status === 403 || (error as { status?: number }).status === 404) {
          return {
            ...base,
            account,
            asn,
            report,
            ...(date === "" ? {} : { date }),
            supported: false,
            reason:
              "botnet feed: no scope on this account/plan — ddos-botnet-feed.read is not granted. Nothing was read.",
          };
        }
        throw error;
      }
    }
    case "dns_record_create": {
      const zone = cfId(input.zone, "zone");
      const type = cfText(input.type, "type", true).toUpperCase();
      const record = cfDnsBody(input, type);
      return { ...base, zone, changed: true, record: await api.createDnsRecord(token, zone, record) };
    }
    case "dns_record_patch": {
      const zone = cfId(input.zone, "zone");
      const recordId = cfId(input.record_id ?? input.recordId, "record_id");
      const patch = cfDnsBody(input, input.type?.toUpperCase());
      if (Object.keys(patch).length === 0) throw configError("dns_record_patch needs at least one field to change");
      return { ...base, zone, changed: true, record: await api.patchDnsRecord(token, zone, recordId, patch) };
    }
    case "dns_record_delete": {
      const zone = cfId(input.zone, "zone");
      const recordId = cfId(input.record_id ?? input.recordId, "record_id");
      return { ...base, zone, changed: true, record: await api.deleteDnsRecord(token, zone, recordId) };
    }
    case "waf_rule_set": {
      const zone = cfId(input.zone, "zone");
      const phase = cfText(input.phase, "phase", true);
      const rules = Array.isArray(input.rules) ? input.rules : [];
      if (rules.length === 0) throw configError("waf_rule_set needs a rules array (an empty array clears the entry point)");
      if (rules.length > 1000) throw configError("waf_rule_set accepts at most 1000 rules in one call");
      if (rules.some((rule) => rule === null || typeof rule !== "object" || Array.isArray(rule))) {
        throw configError("every entry of rules must be an object");
      }
      const ruleset = await api.putPhaseEntrypoint(token, zone, phase, {
        ...(input.name ? { name: input.name } : {}),
        ...(input.description ? { description: input.description } : {}),
        rules,
      });
      return { ...base, zone, phase, changed: true, ruleset };
    }
    case "waf_rule_add": {
      const zone = cfId(input.zone, "zone");
      const rulesetId = cfId(input.ruleset_id, "ruleset_id");
      const rule = input.rule;
      if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
        throw configError("waf_rule_add needs a rule object (action, expression, optional description/enabled)");
      }
      const allowedFields = new Set(["expression", "action", "action_parameters", "description", "enabled"]);
      for (const key of Object.keys(rule)) {
        if (!allowedFields.has(key)) throw configError(`waf_rule_add: "${key}" is not a rule field`);
      }
      if (typeof rule.expression !== "string" || rule.expression.trim() === "") throw configError("waf_rule_add: rule.expression is required");
      if (typeof rule.action !== "string" || rule.action.trim() === "") throw configError("waf_rule_add: rule.action is required");
      return { ...base, zone, rulesetId, changed: true, rule: await api.createRule(token, zone, rulesetId, rule) };
    }
    case "waf_rule_patch": {
      const zone = cfId(input.zone, "zone");
      const rulesetId = cfId(input.ruleset_id, "ruleset_id");
      const ruleId = cfId(input.rule_id, "rule_id");
      const sent = input.rule;
      if (!sent || typeof sent !== "object" || Array.isArray(sent) || Object.keys(sent).length === 0) {
        throw configError("waf_rule_patch needs a rule object with the fields to change");
      }
      const allowedFields = new Set(["expression", "action", "action_parameters", "description", "enabled"]);
      for (const key of Object.keys(sent)) {
        if (!allowedFields.has(key)) throw configError(`waf_rule_patch: "${key}" is not a patchable rule field`);
      }
      const patch: Record<string, unknown> = { ...sent };
      if (patch.expression === undefined || patch.action === undefined) {
        const current = await api.getRule(token, zone, rulesetId, ruleId);
        if (patch.expression === undefined) patch.expression = current.expression;
        if (patch.action === undefined) patch.action = current.action;
      }
      if (typeof patch.expression !== "string" || typeof patch.action !== "string") {
        throw configError("waf_rule_patch cannot read the rule's current expression/action; pass both explicitly");
      }
      return {
        ...base,
        zone,
        rulesetId,
        changed: true,
        versionNote: "each rule mutation bumps the ruleset version",
        rule: await api.patchRule(token, zone, rulesetId, ruleId, patch),
      };
    }
    case "waf_rule_delete": {
      const zone = cfId(input.zone, "zone");
      const rulesetId = cfId(input.ruleset_id, "ruleset_id");
      const ruleId = cfId(input.rule_id, "rule_id");
      return { ...base, zone, rulesetId, changed: true, rule: await api.deleteRule(token, zone, rulesetId, ruleId) };
    }
    case "access_rule_create": {
      const account = cfId(input.account, "account");
      const body = cfAccessRuleBody(input);
      return { ...base, owner: account, changed: true, rule: await api.createAccessRule(token, account, body) };
    }
    case "access_rule_patch": {
      const account = cfId(input.account, "account");
      const ruleId = cfId(input.rule_id, "rule_id");
      const body = cfAccessRuleBody(input);
      return { ...base, owner: account, changed: true, rule: await api.patchAccessRule(token, account, ruleId, body) };
    }
    case "access_rule_delete": {
      const account = cfId(input.account, "account");
      const ruleId = cfId(input.rule_id, "rule_id");
      return { ...base, owner: account, changed: true, rule: await api.deleteAccessRule(token, account, ruleId) };
    }
    case "zone_setting_edit": {
      const zone = cfId(input.zone, "zone");
      const settingId = cfText(input.setting_id, "setting_id", true);
      const value = cfText(input.setting_value, "setting_value", true);
      return { ...base, zone, changed: true, setting: await api.patchZoneSetting(token, zone, settingId, value) };
    }
    case "ddos_override_set": {
      const zone = cfId(input.zone, "zone");
      const httpManagedRulesetId = cfId(input.httpManagedRulesetId, "httpManagedRulesetId");
      const overrides = cfOverrides(input.overrides);
      const body = {
        rules: [
          {
            action: "execute",
            expression: "true",
            action_parameters: { id: httpManagedRulesetId, overrides },
          },
        ],
      };
      const ruleset = await api.putPhaseEntrypoint(token, zone, CF_DDOS_PHASE, body);
      return {
        ...base,
        zone,
        httpManagedRulesetId,
        changed: true,
        ruleset,
        note:
          "ddos_l7: override written (PUT replaces the entry point; the managed defaults stay active where no override applies)",
      };
    }
    default:
      throw configError(`unsupported cloudflare action: ${String(action)}`);
  }
}

function cfAccessRuleBody(input: CloudflareInput): Record<string, unknown> {
  const targets = new Set(["ip", "ip_range", "asn", "country"]);
  const modes = new Set(["block", "challenge", "managed_challenge", "js_challenge", "whitelist"]);
  const target = cfText(input.target, "target", true);
  if (!targets.has(target)) throw configError(`target must be one of ${[...targets].join(", ")}`);
  const value = cfText(input.rule_value, "rule_value", true);
  const mode = cfText(input.mode, "mode", true);
  if (!modes.has(mode)) throw configError(`mode must be one of ${[...modes].join(", ")}`);
  return { mode, notes: input.notes ?? "", configuration: { target, value } };
}

function cfDnsBody(input: CloudflareInput, type?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (type) body.type = type.toUpperCase();
  if (input.name !== undefined) body.name = cfText(input.name, "name", true);
  if (input.content !== undefined) body.content = cfText(input.content, "content", true);
  if (input.ttl !== undefined) body.ttl = input.ttl;
  if (input.proxied !== undefined) body.proxied = input.proxied;
  if (input.priority !== undefined) body.priority = input.priority;
  if (input.comment !== undefined) body.comment = input.comment;
  return body;
}

/* ----------------------------------------------------------------- Gitea */

async function giteaReadFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; ref?: string },
  values?: ConnectorValues,
): Promise<{ path: string; content: string; sha: string }> {
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  const raw = await callGitea<{ content?: string; sha: string }>(
    provider,
    `${giteaRepoPath(input.owner, input.repo)}/contents/${encodePath(input.path)}${query}`,
    {},
    values,
  );
  const content = raw.content ? Buffer.from(raw.content, "base64").toString("utf8") : "";
  return { path: input.path, content, sha: raw.sha };
}

async function giteaReadTree(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path?: string; ref?: string },
  values?: ConnectorValues,
): Promise<unknown> {
  const query = new URLSearchParams({ recursive: "true", per_page: "1000" });
  if (input.ref) query.set("ref", input.ref);
  const raw = await callGitea<{
    tree?: Array<{ path?: string; type?: string; size?: number; sha?: string }>;
    truncated?: boolean;
  }>(
    provider,
    `${giteaRepoPath(input.owner, input.repo)}/git/trees/${encodePath(input.ref || "HEAD")}?${query.toString()}`,
    {},
    values,
  );
  const prefix = (input.path ?? "").replace(/^\/+|\/+$/gu, "");
  const items = (raw.tree ?? [])
    .filter((entry) => typeof entry.path === "string")
    .filter((entry) => prefix === "" || entry.path === prefix || entry.path?.startsWith(`${prefix}/`))
    .map((entry) => ({
      path: entry.path ?? "",
      type: entry.type === "tree" ? "tree" : "file",
      ...(entry.size === undefined ? {} : { size: entry.size }),
      sha: entry.sha ?? "",
    }));
  return { ref: input.ref ?? "HEAD", path: prefix === "" ? "/" : prefix, count: items.length, items, truncated: raw.truncated === true };
}

async function giteaPutFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; content: string; message: string; sha?: string; branch?: string },
  values?: ConnectorValues,
): Promise<unknown> {
  if (!input.message.trim()) throw configError("put_file needs a commit message");
  if (!input.branch?.trim()) throw configError("put_file needs a branch");
  const payload: Record<string, unknown> = {
    message: input.message,
    content: Buffer.from(input.content, "utf8").toString("base64"),
  };
  if (input.sha) payload.sha = input.sha;
  payload.branch = input.branch;
  return callGitea(provider, `${giteaRepoPath(input.owner, input.repo)}/contents/${encodePath(input.path)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  }, values);
}

async function giteaListRepos(
  provider: ResolvedProvider,
  options: { limit?: number; values?: ConnectorValues },
): Promise<{ repos: RepoSummary[] }> {
  const limit = clampLimit(options.limit ?? 30);
  const raw = await callGitea<Array<{ full_name: string; private: boolean; default_branch: string; updated_at?: string }>>(
    provider,
    `/user/repos?limit=${limit}`,
    {},
    options.values,
  );
  return {
    repos: raw.map((repo) => ({
      full_name: repo.full_name,
      private: repo.private,
      default_branch: repo.default_branch,
      pushed_at: repo.updated_at ?? null,
    })),
  };
}

async function callGiteaText(
  provider: ResolvedProvider,
  pathname: string,
  init: CallOptions = {},
  values?: ConnectorValues,
): Promise<string> {
  const timeoutMs = init.timeoutMs ?? values?.requestTimeoutMs ?? 20_000;
  const { timeoutMs: _ignored, allowRefresh = true, retried = false, ...requestInit } = init;
  const response = await fetch(`${giteaApi(provider)}${pathname}`, {
    ...requestInit,
    headers: {
      Accept: "application/json",
      Authorization: `token ${provider.token}`,
      "User-Agent": "paseo-connector-plugin",
      ...(requestInit.headers as Record<string, string> | undefined),
    },
    signal: signalTimeout(timeoutMs),
  });
  if (response.status === 401 && !retried && allowRefresh && values !== undefined) {
    await response.text().catch(() => undefined);
    const renewed = await refreshAccessToken(values, provider);
    if (renewed !== undefined) return callGiteaText(provider, pathname, { ...init, retried: true }, values);
  }
  const text = await response.text();
  if (!response.ok) throw configError(`gitea ${response.status} ${response.statusText}`);
  return text;
}

function giteaRepoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function giteaLabelIds(
  provider: ResolvedProvider,
  owner: string,
  repo: string,
  names: string[],
  values?: ConnectorValues,
): Promise<number[]> {
  if (names.length === 0) return [];
  const labels = await callGitea<Array<{ id: number; name: string }>>(
    provider,
    `${giteaRepoPath(owner, repo)}/labels?limit=100`,
    {},
    values,
  );
  const byName = new Map(labels.map((label) => [label.name, label.id]));
  const ids: number[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const id = byName.get(name);
    if (id === undefined) missing.push(name);
    else ids.push(id);
  }
  if (missing.length > 0) throw configError(`gitea labels not found: ${missing.join(", ")}`);
  return ids;
}

async function giteaRepoAction(
  provider: ResolvedProvider,
  input: RepoActionInput,
  values?: ConnectorValues,
): Promise<unknown> {
  const owner = requirePart(input.owner, "owner");
  const repo = requirePart(input.repo, "repo");
  const base = giteaRepoPath(owner, repo);
  const limit = clampLimit(input.limit ?? 20);

  switch (input.action) {
    case "prs":
      return callGitea(provider, `${base}/pulls?state=${input.state ?? "open"}&limit=${limit}`, {}, values);
    case "issues":
      return callGitea(provider, `${base}/issues?state=${input.state ?? "open"}&type=issues&limit=${limit}`, {}, values);
    case "branches":
      return callGitea(provider, `${base}/branches?limit=${limit}`, {}, values);
    case "commits": {
      const query = new URLSearchParams({ limit: String(limit) });
      if (input.path) query.set("path", input.path);
      if (input.ref) query.set("sha", input.ref);
      return callGitea(provider, `${base}/commits?${query.toString()}`, {}, values);
    }
    case "actions_logs": {
      if (input.runId) return callGitea(provider, `${base}/actions/runs/${encodeURIComponent(input.runId)}/jobs`, {}, values);
      return callGitea(provider, `${base}/actions/runs?limit=${limit}`, {}, values);
    }
    case "pr_files": {
      const number = requireNumber(input.number);
      return callGitea(provider, `${base}/pulls/${number}/files?limit=${limit}`, {}, values);
    }
    case "pr_diff": {
      const number = requireNumber(input.number);
      const diff = await callGiteaText(provider, `${base}/pulls/${number}.diff`, {}, values);
      const limitText = values?.outputLimit ?? 8000;
      return { supported: true, text: diff.slice(0, limitText), truncated: diff.length > limitText };
    }
    case "blame": {
      const path = requirePath(input.path);
      return callGitea(provider, `${base}/commits?path=${encodeURIComponent(path)}&limit=${limit}`, {}, values);
    }
    case "comment":
    case "pull_comment": {
      const number = requireNumber(input.number);
      return callGitea(provider, `${base}/issues/${number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: requireBody(input.body) }),
      }, values);
    }
    case "edit_issue": {
      const number = requireNumber(input.number);
      return callGitea(provider, `${base}/issues/${number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(issuePatch(input)),
      }, values);
    }
    case "issue_create": {
      const title = requireTitle(input.title);
      return callGitea(provider, `${base}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          body: input.body ?? "",
          ...(input.labels === undefined ? {} : { labels: await giteaLabelIds(provider, owner, repo, input.labels, values) }),
          ...(input.assignees === undefined ? {} : { assignees: input.assignees }),
        }),
      }, values);
    }
    case "issue_state": {
      const number = requireNumber(input.number);
      if (input.state !== "open" && input.state !== "closed") {
        throw configError("issue_state needs state: open or closed");
      }
      return callGitea(provider, `${base}/issues/${number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: input.state }),
      }, values);
    }
    case "add_assignees": {
      const number = requireNumber(input.number);
      const assignees = input.assignees ?? [];
      if (assignees.length === 0) throw configError("add_assignees needs at least one login");
      return callGitea(provider, `${base}/issues/${number}/assignees`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assignees }),
      }, values);
    }
    case "set_labels": {
      const number = requireNumber(input.number);
      const ids = await giteaLabelIds(provider, owner, repo, input.labels ?? [], values);
      return callGitea(provider, `${base}/issues/${number}/labels`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: ids }),
      }, values);
    }
    case "create_branch": {
      const branch = requirePart(input.branch, "branch");
      let from = input.from?.trim() ?? "";
      if (from === "") {
        const info = await callGitea<{ default_branch?: string }>(provider, base, {}, values);
        from = info.default_branch?.trim() || "main";
      }
      return callGitea(provider, `${base}/branches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ new_branch_name: branch, old_ref_name: from }),
      }, values);
    }
    case "delete_branch": {
      const branch = requirePart(input.branch, "branch");
      return callGitea(provider, `${base}/branches/${encodeURIComponent(branch)}`, { method: "DELETE" }, values);
    }
    case "create_tag": {
      const tag = requirePart(input.tag, "tag");
      const target = requirePart(input.sha, "sha (a tag needs a commit to point at)");
      return callGitea(provider, `${base}/tags`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tag_name: tag,
          target,
          ...(input.message === undefined || input.message === "" ? {} : { message: input.message }),
        }),
      }, values);
    }
    case "run_dispatch": {
      const workflow = requirePart(input.workflow, "workflow");
      return callGitea(provider, `${base}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref: requirePart(input.ref, "ref"), inputs: input.inputs ?? {} }),
      }, values);
    }
    case "run_cancel":
      requireRun(input.runId);
      return callGitea(provider, `${base}/actions/runs/${input.runId}/cancel`, { method: "POST" }, values);
    case "run_rerun":
      requireRun(input.runId);
      return callGitea(provider, `${base}/actions/runs/${input.runId}/rerun`, { method: "POST" }, values);
    case "delete_run":
      requireRun(input.runId);
      return callGitea(provider, `${base}/actions/runs/${input.runId}`, { method: "DELETE" }, values);
    case "pr_create": {
      const title = requireTitle(input.title);
      return callGitea(provider, `${base}/pulls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          body: input.body ?? "",
          head: requirePart(input.head ?? input.path, "head"),
          base: requirePart(input.base, "base"),
        }),
      }, values);
    }
    case "pr_merge": {
      const number = requireNumber(input.number);
      return callGitea(provider, `${base}/pulls/${number}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          Do: input.method ?? "merge",
          ...(input.commitTitle === undefined ? {} : { MergeTitleField: input.commitTitle }),
          ...(input.commitMessage === undefined ? {} : { MergeMessageField: input.commitMessage }),
        }),
      }, values);
    }
    default:
      throw configError(`unsupported action: ${String((input as { action?: string }).action)}`);
  }
}

/* ------------------------------------------------------------------ push */

const execFileAsync = promisify(execFile);
const REF_PATTERN = /^[A-Za-z0-9._/-]+$/u;

export interface PushInput {
  provider: ProviderId;
  alias?: string;
  path: string;
  owner?: string;
  repo?: string;
  ref?: string;
  private?: boolean;
  dryRun?: boolean;
}

function webOriginOf(apiBase: string): string {
  try {
    const url = new URL(apiBase);
    if (url.host === "api.github.com") return `${url.protocol}//github.com`;
    const host = url.host.startsWith("api.") ? url.host.slice(4) : url.host;
    return `${url.protocol}//${host}`;
  } catch {
    return "https://github.com";
  }
}

async function resolveProjectPath(root: string, candidate: string): Promise<string> {
  const base = path.resolve(root);
  const target = path.resolve(base, candidate || ".");
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw configError("the project path must stay inside this agent's working directory");
  }
  // Resolve symlinks too: a link inside the workspace must not reach outside it.
  let realBase: string;
  let realTarget: string;
  try {
    realBase = await realpath(base);
    realTarget = await realpath(target);
  } catch {
    throw configError("the project path must be an existing directory");
  }
  if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${path.sep}`)) {
    throw configError("the project path must stay inside this agent's working directory");
  }
  return realTarget;
}

async function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, timeoutMs = 300_000) {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "",
    };
  }
}

async function repoExists(
  provider: ResolvedProvider,
  owner: string,
  repo: string,
  values?: ConnectorValues,
): Promise<boolean> {
  try {
    if (provider.id === "gitea") {
      await callGitea(provider, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {}, values);
    } else {
      await callJson(provider, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {}, values);
    }
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
  }
}

async function createRepo(
  provider: ResolvedProvider,
  repo: string,
  isPrivate: boolean,
  values?: ConnectorValues,
): Promise<void> {
  const body = JSON.stringify({ name: repo, private: isPrivate });
  if (provider.id === "gitea") {
    await callGitea(provider, "/user/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    }, values);
    return;
  }
  await callJson(provider, "/user/repos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }, values);
}

/* ------------------------------------------------------------- git auth */

const GIT_PATH = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";

function minimalGitEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: GIT_PATH,
    HOME: home,
    TMPDIR: home,
    LANG: "C",
    LC_ALL: "C",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

async function runGitEnv(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 300_000,
) {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message ?? "",
    };
  }
}

async function runGitClean(args: string[], cwd: string, timeoutMs = 120_000) {
  return runGitEnv(args, cwd, minimalGitEnv(tmpdir()), timeoutMs);
}

interface GitAuth {
  dir: string;
  askpass: string;
  hooks: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Create a one-command askpass credential. The script refuses a prompt for any
 * origin other than the selected provider's HTTPS origin, so a redirect,
 * rewritten URL, or unrelated remote cannot obtain the token. The token lives
 * only in a 0600 file inside the 0700 temp directory.
 */
async function createGitAuth(url: string, username: string, token: string): Promise<GitAuth> {
  const parsed = new URL(url);
  const origin = parsed.origin;
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-connector-git-"));
  try {
    const secretFile = path.join(dir, "secret");
    const askpass = path.join(dir, "askpass.sh");
    const hooks = path.join(dir, "hooks");
    await mkdir(hooks, { mode: 0o700 });
    await writeFile(secretFile, token, { mode: 0o600 });
    await writeFile(
      askpass,
      [
        "#!/bin/sh",
        'prompt="$1"',
        '# Extract the URL Git quoted in its prompt; anything else is refused.',
        'url=$(printf "%s" "$prompt" | sed -n "s/.*\x27\\(https\\{0,1\\}:\\/\\/[^\x27]*\\)\x27.*/\\1/p")',
        '[ -n "$url" ] || exit 1',
        'scheme=${url%%://*}',
        'rest=${url#*://}',
        'authority=${rest%%/*}',
        'authority=${authority##*@}',
        'origin="$scheme://$authority"',
        '[ "$origin" = "$CONNECTOR_GIT_ORIGIN" ] || exit 1',
        'case "$prompt" in',
        '  *sername*) printf "%s\\n" "$CONNECTOR_GIT_USERNAME" ;;',
        '  *) cat "$(dirname "$0")/secret" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    return {
      dir,
      askpass,
      hooks,
      env: minimalGitEnv(dir, {
        GIT_ASKPASS: askpass,
        GIT_ASKPASS_REQUIRE: "force",
        CONNECTOR_GIT_ORIGIN: origin,
        CONNECTOR_GIT_USERNAME: username,
      }),
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
async function disposeGitAuth(auth: GitAuth): Promise<void> {
  await rm(auth.dir, { recursive: true, force: true }).catch(() => undefined);
}

async function runGitWithAuth(
  args: string[],
  cwd: string,
  auth: GitAuth,
  timeoutMs = 300_000,
) {
  return runGitEnv(args, cwd, auth.env, timeoutMs);
}

/**
 * Reject local settings that could rewrite an explicit HTTPS URL or persist /
 * inject credentials. Global and system config are disabled for every Git
 * command in this module; only the repository's own config remains.
 */
async function assertSafeGitConfig(repoPath: string): Promise<void> {
  // Effective config includes include/includeIf files and worktree config, which
  // Git will also read during fetch. Global/system are disabled by the env; an
  // unreadable effective config is a refusal, not a "no rules found" pass.
  const listed = await runGitClean(["-C", repoPath, "config", "--list"], repoPath);
  if (listed.code !== 0) {
    throw configError("the repository's effective Git config could not be read; refusing to authenticate");
  }
  for (const line of listed.stdout.split("\n")) {
    const key = line.split("=", 1)[0]?.trim().toLowerCase() ?? "";
    if (key === "") continue;
    if (
      /^url\..*\.insteadof$/u.test(key) ||
      key === "credential.helper" ||
      /^credential\..*\.helper$/u.test(key) ||
      /^http\.(?:.*\.)?(extraheader|sslcainfo|sslcapath|sslcert|sslkey|sslverify|followredirects|proxy|cookiefile|savecookies)$/u.test(key)
    ) {
      throw configError(
        "this repository's effective Git config contains a URL rewrite, credential helper, HTTP proxy, TLS/redirect override or extra HTTP header; remove it before clone/pull",
      );
    }
  }
}

function assertGitTransport(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw configError("repository URL is not a valid URL");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw configError("repository URL must not contain credentials");
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw configError("Git authentication requires HTTPS (HTTP is allowed only for loopback fixtures)");
  }
  return parsed;
}

function repositoryUrl(
  values: ConnectorValues,
  provider: ProviderId,
  owner: string,
  repo: string,
): string {
  const base = provider === "gitea"
    ? giteaBaseUrl(values)
    : webOriginOf(effectiveApiBase(values, "github"));
  if (base === "") throw configError(`${provider} has no configured Git origin`);
  const url = `${base.replace(/\/+$/u, "")}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
  assertGitTransport(url);
  return url;
}

function safeRef(value: string | undefined, fallback?: string): string {
  const ref = (value ?? fallback ?? "").trim();
  if (
    ref === "" ||
    !REF_PATTERN.test(ref) ||
    ref.startsWith("-") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.endsWith("/") ||
    ref.endsWith(".lock")
  ) {
    throw configError("ref must be a normal branch/tag name");
  }
  return ref;
}

async function ensureLiveGitProvider(
  values: ConnectorValues,
  provider: ProviderId,
  alias: string | undefined,
  projectRoot: string,
): Promise<ResolvedProvider> {
  const resolved = await resolveProvider(values, provider, alias, projectRoot);
  const liveness = await probeToken(values, provider, alias, projectRoot);
  if (liveness.state === "expired") {
    const renewed = await refreshAccessToken(values, resolved, projectRoot);
    if (renewed === undefined) {
      const error = new Error(
        `${provider} token expired/invalid and could not be renewed; store a fresh credential or use Login on the Connector page. No Git operation was attempted.`,
      ) as Error & { code?: string };
      error.code = "CONNECTOR_TOKEN_DEAD";
      throw error;
    }
    // The memoized refresh returns the token explicitly; a concurrent waiter's
    // ResolvedProvider may not have been the object mutated by the initiator.
    resolved.token = renewed;
    // Re-read the identity with the renewed token where the provider exposes
    // one; otherwise use a non-empty basic-auth username below.
    const refreshed = await probeToken(values, provider, alias, projectRoot);
    if (typeof refreshed.login === "string" && refreshed.login !== "") resolved.login = refreshed.login;
  }
  resolved.login =
    (typeof liveness.login === "string" && liveness.login !== "" ? liveness.login : "") ||
    (typeof resolved.login === "string" && resolved.login !== "" ? resolved.login : "") ||
    (provider === "gitea" ? "oauth2" : "x-access-token");
  return resolved;
}

/**
 * Validate a new workspace-relative clone destination WITHOUT reserving it.
 * Existing ancestors are realpath-checked; the parent must already exist so no
 * symlinked directory can be created outside the workspace.
 */
async function planCloneDestination(root: string, candidate: string): Promise<{ destination: string; parent: string }> {
  const base = path.resolve(root);
  const target = path.resolve(base, candidate || "");
  if (target === base || !target.startsWith(`${base}${path.sep}`)) {
    throw configError("the clone destination must be a new directory inside this agent's working directory");
  }
  const realBase = await realpath(base).catch(() => {
    throw configError("the agent working directory does not exist");
  });
  const parent = path.dirname(target);
  let realParent: string;
  try {
    realParent = await realpath(parent);
  } catch {
    throw configError("the clone destination's parent directory must already exist");
  }
  if (realParent !== realBase && !realParent.startsWith(`${realBase}${path.sep}`)) {
    throw configError("the clone destination must stay inside this agent's working directory");
  }
  try {
    await lstat(target);
    throw configError("the clone destination already exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { destination: path.join(realParent, path.basename(target)), parent: realParent };
}

/**
 * Atomically reserve the empty destination immediately before Git runs. Git
 * clones into the reserved directory; on failure only an empty directory is
 * removed, so a concurrent creator can never lose its data to this call.
 */
async function reserveCloneDestination(plan: { destination: string; parent: string }): Promise<void> {
  try {
    await mkdir(plan.destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw configError("the clone destination already exists");
    }
    throw error;
  }
}

async function releaseEmptyCloneDestination(destination: string): Promise<void> {
  try {
    const entries = await readdir(destination);
    if (entries.length === 0) await rmdir(destination);
  } catch {
    // The clone failed after writing files, or Git already cleaned it up.
  }
}

interface GitOpResult {
  code: number;
  stdout: string;
  stderr: string;
}

function gitOutput(result: GitOpResult, token: string, limit: number): string {
  return redact(`${result.stdout}${result.stderr === "" ? "" : `\n${result.stderr}`}`, token).slice(0, limit);
}

export interface CloneInput {
  provider: ProviderId;
  alias?: string;
  owner: string;
  repo: string;
  path: string;
  ref?: string;
}

export interface PullInput {
  provider: ProviderId;
  alias?: string;
  owner: string;
  repo: string;
  path: string;
  ref?: string;
}

function requireGitProvider(value: ProviderId): ProviderId {
  if (value !== "github" && value !== "gitea") {
    throw configError(`private clone/pull supports GitHub and Gitea, not ${value}`);
  }
  return value;
}

function repoPart(value: string, label: string): string {
  const text = requirePart(value, label);
  if (!/^[A-Za-z0-9_.-]+$/u.test(text)) {
    throw configError(`${label} may contain only letters, digits, dot, underscore or dash`);
  }
  return text;
}

/**
 * Authenticated clone into a NEW workspace-relative directory. The token is
 * supplied only through the host-bound askpass helper; the remote URL contains
 * no credentials and no credential helper can persist them.
 */
export async function clone(
  values: ConnectorValues,
  input: CloneInput,
  workspaceRoot: string,
): Promise<unknown> {
  const provider = requireGitProvider(input.provider);
  const owner = repoPart(input.owner, "owner");
  const repo = repoPart(input.repo, "repo");
  const url = repositoryUrl(values, provider, owner, repo);
  const ref = input.ref === undefined || input.ref.trim() === "" ? undefined : safeRef(input.ref);
  const plan = await planCloneDestination(workspaceRoot, input.path);
  // Resolve/refresh and prepare credentials BEFORE reserving a directory, so a
  // typo, missing token or failed auth cannot leave a blocking empty path.
  const resolved = await ensureLiveGitProvider(values, provider, input.alias, workspaceRoot);
  const auth = await createGitAuth(url, resolved.login, resolved.token);
  let reserved = false;
  try {
    await reserveCloneDestination(plan);
    reserved = true;
    const args = [
      "-c",
      "credential.helper=",
      "-c",
      "http.followRedirects=false",
      "-c",
      `core.hooksPath=${auth.hooks}`,
      "-c",
      "submodule.recurse=false",
    ];
    if (provider === "gitea" && values.gitea.allowSelfSigned) args.push("-c", "http.sslVerify=false");
    args.push("clone", "--no-recurse-submodules");
    if (ref !== undefined) args.push("--branch", ref);
    args.push("--", url, plan.destination);
    const cloned = await runGitWithAuth(args, plan.parent, auth);
    if (cloned.code !== 0) {
      throw configError(`git clone failed: ${gitOutput(cloned, resolved.token, values.outputLimit)}`);
    }
    const head = (await runGitClean(["-C", plan.destination, "rev-parse", "--short", "HEAD"], plan.destination)).stdout.trim();
    return {
      ok: true,
      provider,
      alias: resolved.alias,
      owner,
      repo,
      path: plan.destination,
      ref: ref ?? "(default branch)",
      head,
      summary: `Cloned ${owner}/${repo} into ${plan.destination}`,
      output: gitOutput(cloned, resolved.token, values.outputLimit),
    };
  } finally {
    if (reserved) {
      const head = await runGitClean(["-C", plan.destination, "rev-parse", "HEAD"], plan.destination);
      if (head.code !== 0) await releaseEmptyCloneDestination(plan.destination);
    }
    await disposeGitAuth(auth);
  }
}

/**
 * Fetch an explicit trusted URL and fast-forward the current branch only.
 * Local URL rewrites/credential helpers are refused before the token is used.
 */
function canonicalRemote(value: string): string | null {
  const text = value.trim();
  if (text === "") return null;
  let parsed: URL;
  try {
    if (/^[A-Za-z0-9_.-]+@[^:]+:.+/u.test(text)) {
      const host = text.slice(0, text.indexOf(":")).split("@").pop() ?? "";
      const repoPath = text.slice(text.indexOf(":") + 1);
      parsed = new URL(`https://${host}/${repoPath}`);
    } else {
      parsed = new URL(text);
    }
  } catch {
    return null;
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "").replace(/\.git$/u, "");
  return `${parsed.protocol.replace(/:$/u, "").toLowerCase()}://${parsed.host.toLowerCase()}${pathname}`;
}

async function assertOriginMatches(repoPath: string, expected: string): Promise<void> {
  const result = await runGitClean(["-C", repoPath, "config", "--get", "remote.origin.url"], repoPath);
  if (result.code !== 0) return; // no origin: the explicit URL is the authority
  const actual = canonicalRemote(result.stdout);
  const wanted = canonicalRemote(expected);
  if (actual === null || wanted === null || actual !== wanted) {
    throw configError("remote.origin does not match the requested repository; refusing to pull");
  }
}

/**
 * Fetch an explicit trusted URL into a per-attempt ref and fast-forward the
 * current branch only. Local URL rewrites/credential helpers/hooks are refused
 * or disabled before the token is used; merge never sees the token.
 */
export async function pull(
  values: ConnectorValues,
  input: PullInput,
  workspaceRoot: string,
): Promise<unknown> {
  const provider = requireGitProvider(input.provider);
  const owner = repoPart(input.owner, "owner");
  const repo = repoPart(input.repo, "repo");
  const repoPath = await resolveProjectPath(workspaceRoot, input.path);
  await assertSafeGitConfig(repoPath);

  const inside = await runGitClean(["-C", repoPath, "rev-parse", "--is-inside-work-tree"], repoPath);
  if (inside.code !== 0) throw configError("the pull path is not a git working tree");
  const topRun = await runGitClean(["-C", repoPath, "rev-parse", "--show-toplevel"], repoPath);
  if (topRun.code !== 0) throw configError("the pull path has no Git worktree root");
  const realWorkspace = await realpath(workspaceRoot);
  const realTop = await realpath(topRun.stdout.trim());
  if (realTop !== realWorkspace && !realTop.startsWith(`${realWorkspace}${path.sep}`)) {
    throw configError("the repository worktree root is outside this agent's working directory");
  }
  const branchRun = await runGitClean(["-C", repoPath, "symbolic-ref", "--short", "-q", "HEAD"], repoPath);
  if (branchRun.code !== 0 || branchRun.stdout.trim() === "") {
    throw configError("checkout a branch before pulling; detached HEAD is not fast-forwarded");
  }
  const branch = branchRun.stdout.trim();
  const ref = safeRef(input.ref, branch);
  const before = (await runGitClean(["-C", repoPath, "rev-parse", "HEAD"], repoPath)).stdout.trim();
  const url = repositoryUrl(values, provider, owner, repo);
  await assertOriginMatches(repoPath, url);
  const resolved = await ensureLiveGitProvider(values, provider, input.alias, workspaceRoot);
  const attemptRef = `refs/paseo-connector/pull/${randomBytes(8).toString("hex")}`;

  const auth = await createGitAuth(url, resolved.login, resolved.token);
  let fetched;
  try {
    const args = [
      "-C",
      repoPath,
      "-c",
      "credential.helper=",
      "-c",
      "http.followRedirects=false",
      "-c",
      `core.hooksPath=${auth.hooks}`,
      "-c",
      "submodule.recurse=false",
    ];
    if (provider === "gitea" && values.gitea.allowSelfSigned) args.push("-c", "http.sslVerify=false");
    args.push("fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", url, `refs/heads/${ref}:${attemptRef}`);
    fetched = await runGitWithAuth(args, repoPath, auth);
  } finally {
    await disposeGitAuth(auth);
  }
  if (fetched.code !== 0) {
    await runGitClean(["-C", repoPath, "-c", "core.hooksPath=/dev/null", "update-ref", "-d", attemptRef], repoPath);
    throw configError(`git fetch failed: ${gitOutput(fetched, resolved.token, values.outputLimit)}`);
  }

  try {
    const current = await runGitClean(["-C", repoPath, "symbolic-ref", "--short", "-q", "HEAD"], repoPath);
    if (current.code !== 0 || current.stdout.trim() !== branch) {
      throw configError("the checked-out branch changed during the pull; no merge was performed");
    }
    await assertSafeGitConfig(repoPath);
    const merged = await runGitClean(
      ["-C", repoPath, "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "merge", "--ff-only", "--no-edit", attemptRef],
      repoPath,
    );
    if (merged.code !== 0) {
      throw configError(
        `fast-forward pull refused; the branch was not changed: ${gitOutput(merged, resolved.token, values.outputLimit)}`,
      );
    }
    const after = (await runGitClean(["-C", repoPath, "rev-parse", "HEAD"], repoPath)).stdout.trim();
    return {
      ok: true,
      provider,
      alias: resolved.alias,
      owner,
      repo,
      path: repoPath,
      branch,
      ref,
      before,
      after,
      moved: before !== after,
      summary: before === after ? `${branch} is already up to date` : `Fast-forwarded ${branch} ${before.slice(0, 12)} → ${after.slice(0, 12)}`,
      output: gitOutput({ ...merged, stdout: `${fetched.stdout}${merged.stdout}`, stderr: `${fetched.stderr}${merged.stderr}` }, resolved.token, values.outputLimit),
    };
  } finally {
    await runGitClean(["-C", repoPath, "-c", "core.hooksPath=/dev/null", "update-ref", "-d", attemptRef], repoPath);
  }
}

/**
 * Push a workspace project — dry run first, by contract.
 *
 * The token never enters the remote URL, argv, or `.git/config`: it is written
 * to a 0600 file inside a 0700 temporary directory and read by a generated git
 * askpass script. Credential helpers are disabled and the directory is removed
 * in `finally`; all output is redacted before it leaves this module.
 */
export async function push(
  values: ConnectorValues,
  input: PushInput,
  projectRoot: string,
): Promise<unknown> {
  const name = input.provider;
  const dryRun = input.dryRun !== false;
  const projectPath = await resolveProjectPath(projectRoot, input.path);
  const info = await stat(projectPath).catch(() => null);
  if (info === null || !info.isDirectory()) throw configError("the project path must be an existing directory");

  const inside = await runGit(["-C", projectPath, "rev-parse", "--is-inside-work-tree"], projectPath);
  if (inside.code !== 0) throw configError("the project path is not a git working tree (run `git init` there first)");

  const branchRun = await runGit(["-C", projectPath, "rev-parse", "--abbrev-ref", "HEAD"], projectPath);
  const branch = branchRun.stdout.trim() === "" ? "HEAD" : branchRun.stdout.trim();
  const statusRun = await runGit(["-C", projectPath, "status", "--porcelain"], projectPath);
  const dirty = statusRun.stdout.split("\n").filter((line) => line.trim() !== "");
  const headRun = await runGit(["-C", projectPath, "rev-parse", "--short", "HEAD"], projectPath);
  const head = headRun.stdout.trim();

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      provider: name,
      path: projectPath,
      branch,
      head,
      dirtyFiles: dirty.length,
      dirtySample: dirty.slice(0, 10),
      summary: `${projectPath} → ${branch} (${head === "" ? "no commits" : head}); ${dirty.length} uncommitted file${
        dirty.length === 1 ? "" : "s"
      } would NOT be pushed — commit first. Nothing was sent anywhere.`,
    };
  }
  if (dirty.length > 0) {
    throw configError(
      `the working tree has ${dirty.length} uncommitted change(s); commit them before pushing (the push sends commits, not the working tree)`,
    );
  }

  const resolved = await resolveProvider(values, name, input.alias, projectRoot);
  const ref = input.ref === undefined || input.ref === "" ? branch : String(input.ref);
  if (!REF_PATTERN.test(ref)) throw configError("ref is not a valid ref name");

  // A write must not run with a token the liveness probe already calls dead.
  // Renew once (the same helper every request uses) before spawning git.
  const liveness = await probeToken(values, name, input.alias, projectRoot);
  if (liveness.state === "expired") {
    const renewed = await refreshAccessToken(values, resolved, projectRoot);
    if (renewed === undefined) {
      const error = new Error(
        `${name} token expired/invalid and could not be renewed; store a fresh credential or use Login on the Connector page. No push was attempted.`,
      ) as Error & { code?: string };
      error.code = "CONNECTOR_TOKEN_DEAD";
      throw error;
    }
  }

  if (name === "cloudflare") {
    try {
      const result = await execFileAsync("wrangler", ["deploy"], {
        cwd: projectPath,
        env: { ...process.env, CLOUDFLARE_API_TOKEN: resolved.token },
        timeout: 300_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return {
        ok: true,
        dryRun: false,
        provider: name,
        alias: resolved.alias,
        path: projectPath,
        exit: 0,
        summary: "wrangler deploy finished",
        output: redact(`${result.stdout}\n${result.stderr}`, resolved.token).slice(0, values.outputLimit),
      };
    } catch (error) {
      const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        dryRun: false,
        provider: name,
        alias: resolved.alias,
        path: projectPath,
        exit: typeof failure.code === "number" ? failure.code : 1,
        summary: "wrangler deploy failed (see output)",
        output: redact(`${failure.stdout ?? ""}\n${failure.stderr ?? failure.message ?? ""}`, resolved.token).slice(
          0,
          values.outputLimit,
        ),
      };
    }
  }

  const owner = requirePart(input.owner, "owner");
  const repo = requirePart(input.repo, "repo");
  if (!/^[A-Za-z0-9_.-]+$/u.test(owner) || !/^[A-Za-z0-9_.-]+$/u.test(repo)) {
    throw configError("owner and repo may contain only letters, digits, dot, underscore or dash");
  }
  const isPrivate = input.private !== false;
  const exists = await repoExists(resolved, owner, repo, values);
  if (!exists) await createRepo(resolved, repo, isPrivate, values);

  let remoteUrl: string;
  if (name === "gitea") {
    let origin: string;
    try {
      origin = new URL(giteaBaseUrl(values)).origin;
    } catch {
      throw configError("Gitea base URL is not a valid http(s) origin");
    }
    remoteUrl = `${origin}/${owner}/${repo}.git`;
  } else {
    remoteUrl = `${webOriginOf(resolved.apiBase)}/${owner}/${repo}.git`;
  }

  const directory = await mkdtemp(path.join(tmpdir(), "paseo-connector-push-"));
  const secretFile = path.join(directory, "secret");
  const askpassFile = path.join(directory, "askpass.sh");
  try {
    await writeFile(secretFile, resolved.token, { mode: 0o600 });
    await writeFile(
      askpassFile,
      '#!/bin/sh\ncase "$1" in\n  *Username*) printf "%s\\n" "x-access-token" ;;\n  *) cat "$(dirname "$0")/secret" ;;\nesac\n',
      { mode: 0o700 },
    );
    const args = [
      "-C",
      projectPath,
      "-c",
      "credential.helper=",
      "-c",
      `core.askPass=${askpassFile}`,
      "-c",
      "push.default=current",
    ];
    if (name === "gitea" && values.gitea.allowSelfSigned) args.push("-c", "http.sslVerify=false");
    args.push("push", remoteUrl, `HEAD:refs/heads/${ref}`);
    const pushed = await runGit(args, projectPath, {
      GIT_ASKPASS: askpassFile,
      GIT_ASKPASS_REQUIRE: "force",
    });
    const combined = `${pushed.stdout}${pushed.stderr === "" ? "" : `\n${pushed.stderr}`}`;
    const output = redact(combined, resolved.token).slice(0, values.outputLimit);
    if (pushed.code !== 0 && name === "github" && /denied to \S+/iu.test(combined)) {
      const denied = /denied to (\S+)/iu.exec(combined);
      const login = denied === null ? "" : denied[1].replace(/[.,;:]+$/u, "");
      const error = new Error(
        `GitHub refused the Contents write for ${owner}/${repo}${login === "" ? "" : ` as ${login}`}. Expand the OAuth App's permissions (Repository access = All repositories + Contents: Read and write) or re-consent with Contents write, then retry.`,
      ) as Error & { code?: string };
      error.code = "CONNECTOR_PUSH_FORBIDDEN";
      throw error;
    }
    return {
      ok: pushed.code === 0,
      dryRun: false,
      provider: name,
      alias: resolved.alias,
      path: projectPath,
      branch,
      ref,
      repo: `${owner}/${repo}`,
      createdRepository: !exists,
      exit: pushed.code,
      summary:
        pushed.code === 0
          ? `Pushed ${branch} → ${owner}/${repo}:${ref}${exists ? "" : " (repository created)"}`
          : `git push failed with exit ${pushed.code}`,
      output,
    };
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* --------------------------------------------------------------- helpers */

function clampLimit(value: number): number {
  return Math.min(Math.max(Math.trunc(value || 20), 1), 100);
}

function requirePart(value: string | undefined, label: string): string {
  if (!value || !value.trim()) throw configError(`this action needs ${label}`);
  return value.trim();
}

function requireNumber(value: string | undefined): string {
  const number = requirePart(value, "a number (PR or issue)");
  if (!/^\d+$/u.test(number)) throw configError("number must be a positive integer");
  return number;
}

function requireRun(value: string | undefined): string {
  const run = requirePart(value, "a runId");
  if (!/^\d+$/u.test(run)) throw configError("runId must be a positive integer");
  return run;
}

function requirePath(value: string | undefined): string {
  return requirePart(value, "a path");
}

function requireBody(value: string | undefined): string {
  if (value === undefined || value.trim() === "") throw configError("this action needs a body");
  return value;
}

function requireTitle(value: string | undefined): string {
  return requirePart(value, "a title");
}

function cfId(value: string | undefined, label: string): string {
  const id = requirePart(value, label);
  if (!/^[0-9a-f]{32}$/iu.test(id)) throw configError(`${label} must be a 32-character id`);
  return id;
}

function cfText(value: string | undefined, label: string, required = false): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (required && text === "") throw configError(`${label} is required`);
  return text;
}

export function configError(message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = "CONNECTOR_BAD_REQUEST";
  return error;
}

function encodePath(pathname: string): string {
  return pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
