/**
 * Connector operations — the Paseo port of the DSH bundle's `lib/operations.js`.
 *
 * WHAT CHANGED IN THE PORT
 * ------------------------
 * * Credentials: the DSH plugin resolved reference NAMES (`GITHUB_TOKEN`) from
 *   `$DSH_HOME/.credentials.yaml`. Here the value comes from the host-scoped
 *   plugin settings, with the environment as a fallback (useful for CI and for
 *   keeping a token out of the settings document entirely).
 * * No value ever leaves this module: readers return provider STATE, never a
 *   token, its length, or a mask of it.
 *
 * The HTTP surface is deliberately GitHub-first. Gitea reuses the same call
 * shape with its own base URL; Cloudflare covers zones and DNS, which is the
 * part most agent work needs.
 */
import type { ProviderState } from "../shared/contracts";
import type { ConnectorValues } from "../shared/settings";
import { loadCredentials } from "./credentials";

const CREDENTIAL_REFS: Record<string, string> = {
  github: "GITHUB_TOKEN",
  gitea: "GITEA_TOKEN",
  cloudflare: "CLOUDFLARE_API_TOKEN",
};

const LABELS: Record<string, string> = {
  github: "GitHub",
  gitea: "Gitea",
  cloudflare: "Cloudflare",
};

export type ProviderId = "github" | "gitea" | "cloudflare";

export interface ResolvedProvider {
  id: ProviderId;
  token: string | null;
  login: string;
  apiBase: string;
}

function apiBaseFor(values: ConnectorValues, provider: ProviderId): string {
  if (provider === "github") return values.githubApiBase.trim() || "https://api.github.com";
  if (provider === "cloudflare") return values.cloudflareApiBase.trim() || "https://api.cloudflare.com";
  return values.giteaBaseUrl.trim().replace(/\/$/, "");
}

/**
 * Resolve one provider from the credential store.
 *
 * The token comes from the file the login wrote; it is never read from settings,
 * because settings are public configuration and are returned to the client.
 */
export async function resolveProvider(values: ConnectorValues, provider: ProviderId): Promise<ResolvedProvider> {
  const store = await loadCredentials();
  const credential = store[provider];
  return {
    id: provider,
    token: credential?.token?.trim() ? credential.token.trim() : null,
    login: credential?.login ?? "",
    apiBase: apiBaseFor(values, provider),
  };
}

export async function providerStates(values: ConnectorValues): Promise<ProviderState[]> {
  const store = await loadCredentials();
  return (["github", "gitea", "cloudflare"] as ProviderId[]).map((id) => {
    const credential = store[id];
    const connected = Boolean(credential?.token?.trim());
    const needsBase = id === "gitea" && values.giteaBaseUrl.trim().length === 0;
    return {
      id,
      label: LABELS[id] ?? id,
      connected: connected && !needsBase,
      login: credential?.login ? credential.login : null,
      detail: needsBase && connected ? "Set the Gitea base URL" : null,
      credentialRef: CREDENTIAL_REFS[id],
      autoRenew: Boolean(credential?.refreshToken),
      storedAt: "file",
    };
  });
}

export async function requireProvider(values: ConnectorValues, provider: ProviderId): Promise<ResolvedProvider> {
  const resolved = await resolveProvider(values, provider);
  if (!resolved.token) {
    throw new Error(
      `${provider} is not connected. Open the Connector page in Paseo and press Login for ${LABELS[provider] ?? provider}.`,
    );
  }
  if (provider === "gitea" && !resolved.apiBase) {
    throw new Error("gitea is missing its base URL; set it on the Connector page.");
  }
  return resolved;
}

async function callJson<T>(
  provider: ResolvedProvider,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "paseo-connector-plugin",
    ...(init.headers as Record<string, string> | undefined),
  };
  if (provider.id === "cloudflare") headers.Authorization = `Bearer ${provider.token}`;
  else headers.Authorization = `token ${provider.token}`;

  const response = await fetch(`${provider.apiBase.replace(/\/$/, "")}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(20_000),
  });

  const text = await response.text();
  if (!response.ok) {
    const body = text.slice(0, 400);
    throw new Error(`${provider.id} ${response.status} ${response.statusText}: ${body}`);
  }
  if (text.length === 0) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { raw: text } as unknown as T;
  }
}

/* ------------------------------------------------------------------ GitHub */

export interface RepoSummary {
  full_name: string;
  private: boolean;
  default_branch: string;
  pushed_at: string | null;
}

export async function listRepos(
  provider: ResolvedProvider,
  options: { limit?: number; visibility?: "all" | "public" | "private" } = {},
): Promise<{ repos: RepoSummary[] }> {
  if (provider.id === "gitea") return giteaListRepos(provider, options);
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const raw = await callJson<RepoSummary[]>(
    provider,
    `/user/repos?per_page=${limit}&sort=pushed&visibility=${options.visibility ?? "all"}`,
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

export const READ_ACTIONS = ["prs", "issues", "branches", "commits", "pr_files", "pr_diff", "blame"] as const;
export const WRITE_ACTIONS = ["comment", "issue_create", "issue_state", "pr_create", "pr_merge", "set_labels"] as const;

export type RepoAction = (typeof READ_ACTIONS)[number] | (typeof WRITE_ACTIONS)[number];

export function isWriteAction(action: string): boolean {
  return (WRITE_ACTIONS as readonly string[]).includes(action);
}

export async function repoAction(
  provider: ResolvedProvider,
  input: {
    owner: string;
    repo: string;
    action: RepoAction;
    number?: string;
    path?: string;
    title?: string;
    body?: string;
    state?: "open" | "closed";
    labels?: string[];
    method?: "merge" | "squash" | "rebase";
    limit?: number;
  },
): Promise<unknown> {
  if (provider.id === "gitea") return giteaRepoAction(provider, input);
  const base = `/repos/${input.owner}/${input.repo}`;
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

  switch (input.action) {
    case "prs":
      return callJson(provider, `${base}/pulls?state=all&per_page=${limit}`);
    case "issues":
      return callJson(provider, `${base}/issues?state=all&per_page=${limit}`);
    case "branches":
      return callJson(provider, `${base}/branches?per_page=${limit}`);
    case "commits":
      return callJson(provider, `${base}/commits?per_page=${limit}`);
    case "pr_files": {
      requireNumber(input.number);
      return callJson(provider, `${base}/pulls/${input.number}/files?per_page=${limit}`);
    }
    case "pr_diff": {
      requireNumber(input.number);
      return callJson(provider, `${base}/pulls/${input.number}`, {
        headers: { Accept: "application/vnd.github.v3.diff" },
      });
    }
    case "blame": {
      const path = requirePath(input.path);
      return callJson(provider, `${base}/commits?path=${encodeURIComponent(path)}&per_page=${limit}`);
    }
    case "comment": {
      requireNumber(input.number);
      const body = requireBody(input.body);
      return callJson(provider, `${base}/issues/${input.number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    }
    case "issue_create": {
      const title = requireTitle(input.title);
      return callJson(provider, `${base}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body: input.body ?? "" }),
      });
    }
    case "issue_state": {
      requireNumber(input.number);
      if (!input.state) throw new Error("issue_state needs state: open or closed");
      return callJson(provider, `${base}/issues/${input.number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: input.state }),
      });
    }
    case "pr_create": {
      const title = requireTitle(input.title);
      return callJson(provider, `${base}/pulls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body: input.body ?? "", head: input.path ?? "", base: input.state ?? "main" }),
      });
    }
    case "pr_merge": {
      requireNumber(input.number);
      return callJson(provider, `${base}/pulls/${input.number}/merge`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ merge_method: input.method ?? "merge" }),
      });
    }
    case "set_labels": {
      requireNumber(input.number);
      return callJson(provider, `${base}/issues/${input.number}/labels`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: input.labels ?? [] }),
      });
    }
    default:
      throw new Error(`unsupported action: ${String(input.action)}`);
  }
}

/* ------------------------------------------------------------------- Files */

export async function readFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; ref?: string },
): Promise<{ path: string; content: string; sha: string }> {
  if (provider.id === "gitea") return giteaReadFile(provider, input);
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  const raw = await callJson<{ content?: string; encoding?: string; sha: string }>(
    provider,
    `/repos/${input.owner}/${input.repo}/contents/${encodePath(input.path)}${query}`,
  );
  const content = raw.encoding === "base64" && raw.content ? Buffer.from(raw.content, "base64").toString("utf8") : "";
  return { path: input.path, content, sha: raw.sha };
}

export async function readTree(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path?: string; ref?: string },
): Promise<unknown> {
  if (provider.id === "gitea") return giteaReadTree(provider, input);
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  return callJson(
    provider,
    `/repos/${input.owner}/${input.repo}/contents/${encodePath(input.path ?? "")}${query}`,
  );
}

export async function putFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; content: string; message: string; sha?: string; branch?: string },
): Promise<unknown> {
  if (provider.id === "gitea") return giteaPutFile(provider, input);
  if (!input.message.trim()) throw new Error("put_file needs a commit message");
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
  });
}

/* -------------------------------------------------------------- Cloudflare */

export async function cloudflare(
  provider: ResolvedProvider,
  input: { action: string; zone?: string; name?: string; type?: string; content?: string; recordId?: string; proxied?: boolean; ttl?: number; limit?: number },
): Promise<unknown> {
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
  switch (input.action) {
    case "zones":
      return callJson(provider, `/client/v4/zones?per_page=${limit}`);
    case "dns_records": {
      if (!input.zone) throw new Error("dns_records needs a zone id");
      return callJson(provider, `/client/v4/zones/${input.zone}/dns_records?per_page=${limit}`);
    }
    case "dns_record_create": {
      if (!input.zone) throw new Error("dns_record_create needs a zone id");
      if (!input.name || !input.type || !input.content) throw new Error("name, type and content are required");
      return callJson(provider, `/client/v4/zones/${input.zone}/dns_records`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: input.name,
          type: input.type,
          content: input.content,
          proxied: input.proxied ?? false,
          ttl: input.ttl ?? 1,
        }),
      });
    }
    case "dns_record_delete": {
      if (!input.zone || !input.recordId) throw new Error("dns_record_delete needs zone and recordId");
      return callJson(provider, `/client/v4/zones/${input.zone}/dns_records/${input.recordId}`, { method: "DELETE" });
    }
    default:
      throw new Error(`unsupported cloudflare action: ${input.action}`);
  }
}


/* ------------------------------------------------------------------- Gitea */

/**
 * Gitea answers on `/api/v1` of the instance origin, with the same verb
 * vocabulary the GitHub half uses. A few shapes differ and are handled here:
 * `POST /pulls/{n}/merge` takes a capitalised `Do`, labels are ids rather than
 * names, and a PR's diff is a `.diff` document instead of a negotiated media
 * type.
 */
function giteaApi(provider: ResolvedProvider): string {
  return `${provider.apiBase.replace(/\/$/, "")}/api/v1`;
}

function giteaRepoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

async function callGitea<T>(provider: ResolvedProvider, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${giteaApi(provider)}${path}`, {
    ...init,
    headers: {
      Accept: "application/json",
      Authorization: `token ${provider.token}`,
      "User-Agent": "paseo-connector-plugin",
      ...(init.headers as Record<string, string> | undefined),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`gitea ${response.status} ${response.statusText}: ${text.slice(0, 400)}`);
  if (text.length === 0) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return { raw: text } as unknown as T;
  }
}


async function giteaReadFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; ref?: string },
): Promise<{ path: string; content: string; sha: string }> {
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  const raw = await callGitea<{ content?: string; sha: string }>(
    provider,
    `${giteaRepoPath(input.owner, input.repo)}/contents/${encodePath(input.path)}${query}`,
  );
  const content = raw.content ? Buffer.from(raw.content, "base64").toString("utf8") : "";
  return { path: input.path, content, sha: raw.sha };
}

async function giteaReadTree(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path?: string; ref?: string },
): Promise<unknown> {
  const query = input.ref ? `?ref=${encodeURIComponent(input.ref)}` : "";
  return callGitea(
    provider,
    `${giteaRepoPath(input.owner, input.repo)}/contents/${encodePath(input.path ?? "")}${query}`,
  );
}

async function giteaPutFile(
  provider: ResolvedProvider,
  input: { owner: string; repo: string; path: string; content: string; message: string; sha?: string; branch?: string },
): Promise<unknown> {
  if (!input.message.trim()) throw new Error("put_file needs a commit message");
  const payload: Record<string, unknown> = {
    message: input.message,
    content: Buffer.from(input.content, "utf8").toString("base64"),
  };
  if (input.sha) payload.sha = input.sha;
  if (input.branch) payload.branch = input.branch;
  return callGitea(provider, `${giteaRepoPath(input.owner, input.repo)}/contents/${encodePath(input.path)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function giteaListRepos(
  provider: ResolvedProvider,
  options: { limit?: number },
): Promise<{ repos: RepoSummary[] }> {
  const limit = Math.min(Math.max(options.limit ?? 30, 1), 100);
  const raw = await callGitea<Array<{ full_name: string; private: boolean; default_branch: string; updated_at?: string }>>(
    provider,
    `/user/repos?limit=${limit}`,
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

async function giteaLabelIds(provider: ResolvedProvider, owner: string, repo: string, names: string[]): Promise<number[]> {
  if (names.length === 0) return [];
  const labels = await callGitea<Array<{ id: number; name: string }>>(
    provider,
    `${giteaRepoPath(owner, repo)}/labels?limit=100`,
  );
  const byName = new Map(labels.map((label) => [label.name, label.id]));
  const ids: number[] = [];
  const missing: string[] = [];
  for (const name of names) {
    const id = byName.get(name);
    if (id === undefined) missing.push(name);
    else ids.push(id);
  }
  if (missing.length > 0) throw new Error(`gitea labels not found: ${missing.join(", ")}`);
  return ids;
}

async function giteaRepoAction(provider: ResolvedProvider, input: Parameters<typeof repoAction>[1]): Promise<unknown> {
  const base = giteaRepoPath(input.owner, input.repo);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);

  switch (input.action) {
    case "prs":
      return callGitea(provider, `${base}/pulls?state=all&limit=${limit}`);
    case "issues":
      return callGitea(provider, `${base}/issues?state=all&type=issues&limit=${limit}`);
    case "branches":
      return callGitea(provider, `${base}/branches?limit=${limit}`);
    case "commits":
      return callGitea(provider, `${base}/commits?limit=${limit}`);
    case "pr_files":
    case "pr_diff": {
      const number = requireNumber(input.number);
      const response = await fetch(`${giteaApi(provider)}${base}/pulls/${number}.diff`, {
        headers: { Authorization: `token ${provider.token}`, "User-Agent": "paseo-connector-plugin" },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`gitea ${response.status} ${response.statusText}`);
      const diff = await response.text();
      return { diff: diff.slice(0, 20_000) };
    }
    case "blame": {
      const path = requirePath(input.path);
      return callGitea(provider, `${base}/commits?path=${encodeURIComponent(path)}&limit=${limit}`);
    }
    case "comment": {
      const number = requireNumber(input.number);
      const body = requireBody(input.body);
      return callGitea(provider, `${base}/issues/${number}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body }),
      });
    }
    case "issue_create": {
      const title = requireTitle(input.title);
      return callGitea(provider, `${base}/issues`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body: input.body ?? "" }),
      });
    }
    case "issue_state": {
      const number = requireNumber(input.number);
      if (!input.state) throw new Error("issue_state needs state: open or closed");
      return callGitea(provider, `${base}/issues/${number}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: input.state }),
      });
    }
    case "pr_create": {
      const title = requireTitle(input.title);
      return callGitea(provider, `${base}/pulls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body: input.body ?? "", head: input.path ?? "", base: input.state ?? "main" }),
      });
    }
    case "pr_merge": {
      const number = requireNumber(input.number);
      return callGitea(provider, `${base}/pulls/${number}/merge`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ Do: input.method ?? "merge" }),
      });
    }
    case "set_labels": {
      const number = requireNumber(input.number);
      const ids = await giteaLabelIds(provider, input.owner, input.repo, input.labels ?? []);
      return callGitea(provider, `${base}/issues/${number}/labels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ labels: ids }),
      });
    }
    default:
      throw new Error(`unsupported action: ${String(input.action)}`);
  }
}

/* ---------------------------------------------------------------- helpers */

function requireNumber(value: string | undefined): string {
  if (!value || !value.trim()) throw new Error("this action needs a number (PR or issue)");
  return value.trim();
}
function requirePath(value: string | undefined): string {
  if (!value || !value.trim()) throw new Error("this action needs a path");
  return value.trim();
}
function requireBody(value: string | undefined): string {
  if (!value || !value.trim()) throw new Error("this action needs a body");
  return value;
}
function requireTitle(value: string | undefined): string {
  if (!value || !value.trim()) throw new Error("this action needs a title");
  return value.trim();
}
function encodePath(path: string): string {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
