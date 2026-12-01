/**
 * OAuth for the connector: GitHub device flow, Cloudflare PKCE, Gitea code flow.
 *
 * WHY THIS FILE EXISTS AT ALL
 * ---------------------------
 * The DSH bundle answered `/api/connector/oauth/<provider>/callback` on the DSH
 * host, so its redirects landed on an origin the user was already browsing.
 * Paseo plugins cannot register HTTP routes, so the redirect flows here land on
 * a listener this process starts itself. The GitHub flow needs no callback at
 * all, which is why it is the one that always works.
 *
 * SECURITY RULES CARRIED OVER FROM THE DSH MODULE
 * ------------------------------------------------
 *   * `state` is 32 random bytes, base64url, never derived from anything.
 *   * It is single-use: consuming removes it, so a replayed callback is refused.
 *   * It expires after ten minutes.
 *   * The pending map is bounded, so repeated logins cannot grow the process.
 *   * A client secret and a PKCE verifier are handed to exactly one token
 *     request and never logged or returned.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

import type { ConnectorValues } from "../shared/settings";
import { setCredential, type ProviderId } from "./credentials";

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_CAPACITY = 16;

interface PendingRedirect {
  provider: ProviderId;
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  createdAt: number;
}

interface PendingDevice {
  provider: ProviderId;
  deviceCode: string;
  clientId: string;
  createdAt: number;
  lastStatus: string;
}

const pendingRedirects = new Map<string, PendingRedirect>();
const pendingDevices = new Map<ProviderId, PendingDevice>();
const lastResult = new Map<ProviderId, { status: "connected" | "error"; message: string; login: string | null }>();

function prune(): void {
  const now = Date.now();
  for (const [key, entry] of pendingRedirects) {
    if (now - entry.createdAt > STATE_TTL_MS) pendingRedirects.delete(key);
  }
  while (pendingRedirects.size > STATE_CAPACITY) {
    const oldest = pendingRedirects.keys().next().value;
    if (oldest === undefined) break;
    pendingRedirects.delete(oldest);
  }
  for (const [provider, entry] of pendingDevices) {
    if (now - entry.createdAt > STATE_TTL_MS) pendingDevices.delete(provider);
  }
}

function randomState(): string {
  return randomBytes(32).toString("base64url");
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function markResult(provider: ProviderId, status: "connected" | "error", message: string, login: string | null): void {
  lastResult.set(provider, { status, message, login });
}

export function resultOf(provider: ProviderId): { status: "connected" | "error"; message: string; login: string | null } | null {
  return lastResult.get(provider) ?? null;
}

/* --------------------------------------------------------- GitHub device */

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export async function startGithubDevice(clientId: string, scopes: string): Promise<DeviceStart> {
  const response = await fetch("https://github.com/login/device/code", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId, scope: scopes }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`github device/code ${response.status}: ${text.slice(0, 300)}`);
  const body = JSON.parse(text) as {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error?: string;
    error_description?: string;
  };
  if (body.error || !body.device_code || !body.user_code) {
    throw new Error(body.error_description ?? body.error ?? "GitHub did not return a device code");
  }
  const start: DeviceStart = {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUri: body.verification_uri ?? "https://github.com/login/device",
    expiresInSeconds: body.expires_in ?? 900,
    intervalSeconds: body.interval ?? 5,
  };
  pendingDevices.set("github", {
    provider: "github",
    deviceCode: start.deviceCode,
    clientId,
    createdAt: Date.now(),
    lastStatus: "pending",
  });
  return start;
}

export async function pollGithubDevice(clientId: string): Promise<{ status: "pending" | "connected" | "error"; message: string; login: string | null }> {
  const entry = pendingDevices.get("github");
  if (!entry) return { status: "error", message: "No GitHub login is in progress. Press Login again.", login: null };

  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: clientId || entry.clientId,
      device_code: entry.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let body: { access_token?: string; refresh_token?: string; scope?: string; error?: string; error_description?: string };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return { status: "error", message: text.slice(0, 300), login: null };
  }

  if (body.access_token) {
    const login = await fetchGithubLogin(body.access_token);
    await setCredential("github", {
      token: body.access_token,
      refreshToken: body.refresh_token ?? "",
      login,
      scopes: body.scope ?? "",
      obtainedAt: new Date().toISOString(),
    });
    pendingDevices.delete("github");
    markResult("github", "connected", `Signed in as ${login || "GitHub"}`, login || null);
    return { status: "connected", message: `Signed in as ${login || "GitHub"}`, login: login || null };
  }
  if (body.error === "authorization_pending") return { status: "pending", message: "Waiting for you to approve the code…", login: null };
  if (body.error === "slow_down") return { status: "pending", message: "Polling too fast; waiting…", login: null };
  if (body.error === "expired_token") {
    pendingDevices.delete("github");
    markResult("github", "error", "The code expired. Press Login again.", null);
    return { status: "error", message: "The code expired. Press Login again.", login: null };
  }
  if (body.error === "access_denied") {
    pendingDevices.delete("github");
    markResult("github", "error", "Login was cancelled.", null);
    return { status: "error", message: "Login was cancelled.", login: null };
  }
  return { status: "error", message: body.error_description ?? body.error ?? "GitHub refused the exchange", login: null };
}

async function fetchGithubLogin(token: string): Promise<string> {
  try {
    const response = await fetch("https://api.github.com/user", {
      headers: { Accept: "application/vnd.github+json", Authorization: `token ${token}`, "User-Agent": "paseo-connector-plugin" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { login?: string };
    return body.login ?? "";
  } catch {
    return "";
  }
}


/** Best-effort account label for the badge. Never throws, never blocks a login. */
export async function fetchAccountName(provider: ProviderId, token: string, values: ConnectorValues): Promise<string> {
  try {
    if (provider === "cloudflare") {
      const response = await fetch(`${values.cloudflareApiBase.trim() || "https://api.cloudflare.com"}/client/v4/user`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return "";
      const body = (await response.json()) as { result?: { email?: string; username?: string } };
      return body.result?.email ?? body.result?.username ?? "";
    }
    if (provider === "gitea") {
      const base = values.giteaBaseUrl.trim().replace(/\/$/, "");
      const response = await fetch(`${base}/api/v1/user`, {
        headers: { Authorization: `token ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return "";
      const body = (await response.json()) as { login?: string; full_name?: string };
      return body.login ?? body.full_name ?? "";
    }
    const response = await fetch("https://api.github.com/user", {
      headers: { Authorization: `token ${token}`, Accept: "application/vnd.github+json", "User-Agent": "paseo-connector-plugin" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return "";
    const body = (await response.json()) as { login?: string };
    return body.login ?? "";
  } catch {
    return "";
  }
}


/* ------------------------------------------------------ Server-side watcher */

/**
 * The daemon polls the device flow itself.
 *
 * WHY: the browser used to poll, so a closed tab, a component unmount, or one
 * rejected RPC stranded the login with no visible result — the user approved the
 * code on GitHub and nothing changed. The watcher owns the loop, writes the
 * credential when it lands, and the UI only reads state.
 */
export interface WatchState {
  provider: ProviderId;
  status: "pending" | "connected" | "error";
  message: string;
  login: string | null;
  userCode: string | null;
  verificationUri: string | null;
  startedAt: number;
  /** Kept so a repeated press returns the SAME code instead of starting a new one. */
  start: DeviceStart | null;
}

const watches = new Map<ProviderId, WatchState>();

export function watchStatus(provider: ProviderId): WatchState | null {
  return watches.get(provider) ?? null;
}

export async function beginGithubWatch(values: ConnectorValues): Promise<DeviceStart> {
  // A press while a login is already in flight must not mint a second code: the
  // user would approve the one on screen while the watcher polled the new one,
  // and the approval would look like it did nothing.
  const existing = watches.get("github");
  if (existing && existing.status === "pending" && existing.start && Date.now() - existing.startedAt < 10 * 60 * 1000) {
    return existing.start;
  }

  const clientId = values.githubClientId.trim();
  const start = await startGithubDevice(clientId, values.githubScopes.trim() || "repo workflow");

  const watch: WatchState = {
    provider: "github",
    status: "pending",
    message: "Waiting for you to approve the code on GitHub…",
    login: null,
    userCode: start.userCode,
    verificationUri: start.verificationUri,
    startedAt: Date.now(),
    start,
  };
  watches.set("github", watch);
  console.log(`[connector] github device flow started (expires in ${start.expiresInSeconds}s)`);

  const deadline = Date.now() + start.expiresInSeconds * 1000;
  const intervalMs = Math.max(start.intervalSeconds, 5) * 1000;

  const tick = async (): Promise<void> => {
    if (watch.status !== "pending") return;
    if (Date.now() > deadline) {
      watch.status = "error";
      watch.message = "The code expired before it was approved. Press Login again.";
      markResult("github", "error", watch.message, null);
      console.log("[connector] github device flow expired");
      return;
    }
    try {
      const result = await pollGithubDevice(clientId);
      if (result.status === "connected") {
        watch.status = "connected";
        watch.message = result.message;
        watch.login = result.login;
        console.log(`[connector] github login complete: ${result.message}`);
        return;
      }
      if (result.status === "error") {
        watch.status = "error";
        watch.message = result.message;
        markResult("github", "error", result.message, null);
        console.log(`[connector] github login failed: ${result.message}`);
        return;
      }
      watch.message = result.message;
    } catch (error) {
      // A transient network error must not kill a login the user already approved.
      watch.message = `Retrying after an error: ${error instanceof Error ? error.message : String(error)}`;
      console.log(`[connector] github poll retry: ${watch.message}`);
    }
    setTimeout(() => void tick(), intervalMs);
  };

  setTimeout(() => void tick(), intervalMs);
  return start;
}

/* -------------------------------------------------- Redirect flow builders */

export function callbackBase(values: ConnectorValues): string {
  const origin = values.oauthCallbackOrigin.trim().replace(/\/$/, "");
  if (origin.length > 0) return origin;
  return `http://127.0.0.1:${values.oauthPort}`;
}

export function callbackUrlFor(values: ConnectorValues, provider: ProviderId): string {
  return `${callbackBase(values)}/oauth/callback/${provider}`;
}

export interface RedirectStart {
  authorizeUrl: string;
  redirectUri: string;
}

export function startCloudflare(values: ConnectorValues, challenge: string, state: string, redirectUri: string): string {
  const scopes = values.cloudflareScopes.trim();
  const query = new URLSearchParams({
    client_id: values.cloudflareClientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (scopes.length > 0) query.set("scope", scopes);
  return `https://dash.cloudflare.com/oauth2/auth?${query.toString()}`;
}

export function startGitea(values: ConnectorValues, state: string, redirectUri: string): string {
  const base = values.giteaBaseUrl.trim().replace(/\/$/, "");
  const query = new URLSearchParams({
    client_id: values.giteaClientId.trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });
  if (values.giteaScopes.trim().length > 0) query.set("scope", values.giteaScopes.trim());
  return `${base}/login/oauth/authorize?${query.toString()}`;
}

export function beginRedirect(
  values: ConnectorValues,
  provider: ProviderId,
  redirectUri: string,
): { authorizeUrl: string } {
  prune();
  const state = randomState();
  const { verifier, challenge } = pkcePair();
  const clientId = provider === "cloudflare" ? values.cloudflareClientId.trim() : values.giteaClientId.trim();
  const clientSecret = provider === "gitea" ? values.giteaClientSecret.trim() : "";

  if (clientId.length === 0) throw new Error(`${provider} has no client id configured.`);
  if (provider === "gitea" && values.giteaBaseUrl.trim().length === 0) throw new Error("gitea needs its base URL.");

  pendingRedirects.set(state, {
    provider,
    state,
    verifier,
    redirectUri,
    clientId,
    clientSecret,
    createdAt: Date.now(),
  });

  const authorizeUrl =
    provider === "cloudflare" ? startCloudflare(values, challenge, state, redirectUri) : startGitea(values, state, redirectUri);
  return { authorizeUrl };
}

/** Single-use state lookup. Removes the entry whatever the outcome. */
function consumeState(state: string): PendingRedirect | null {
  prune();
  const entry = pendingRedirects.get(state);
  if (!entry) return null;
  pendingRedirects.delete(state);
  return entry;
}

export async function completeRedirect(values: ConnectorValues, provider: ProviderId, code: string): Promise<{ ok: boolean; message: string }> {
  // Find the most recent pending entry for this provider (paste-code path has no state).
  let entry: PendingRedirect | null = null;
  for (const candidate of pendingRedirects.values()) {
    if (candidate.provider === provider) entry = candidate;
  }
  if (!entry) return { ok: false, message: "No login is in progress for this provider. Press Login again." };
  pendingRedirects.delete(entry.state);
  return exchange(values, entry, code);
}

async function exchange(values: ConnectorValues, entry: PendingRedirect, code: string): Promise<{ ok: boolean; message: string }> {
  try {
    if (entry.provider === "cloudflare") {
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: entry.clientId,
        code,
        redirect_uri: entry.redirectUri,
        code_verifier: entry.verifier,
      });
      const response = await fetch("https://dash.cloudflare.com/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`cloudflare token ${response.status}: ${text.slice(0, 300)}`);
      const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string; scope?: string; error_description?: string };
      if (!parsed.access_token) throw new Error(parsed.error_description ?? "Cloudflare returned no access token");
      const cfLogin = await fetchAccountName("cloudflare", parsed.access_token, values);
      await setCredential("cloudflare", {
        token: parsed.access_token,
        refreshToken: parsed.refresh_token ?? "",
        login: cfLogin,
        scopes: parsed.scope ?? values.cloudflareScopes,
        obtainedAt: new Date().toISOString(),
      });
      markResult("cloudflare", "connected", cfLogin ? `Connected as ${cfLogin}` : "Cloudflare connected.", cfLogin || null);
      return { ok: true, message: cfLogin ? `Connected as ${cfLogin}` : "Cloudflare connected." };
    }

    const base = values.giteaBaseUrl.trim().replace(/\/$/, "");
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: entry.clientId,
      client_secret: entry.clientSecret,
      code,
      redirect_uri: entry.redirectUri,
    });
    const response = await fetch(`${base}/login/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`gitea token ${response.status}: ${text.slice(0, 300)}`);
    const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string; error_description?: string };
    if (!parsed.access_token) throw new Error(parsed.error_description ?? "Gitea returned no access token");
    const giteaLogin = await fetchAccountName("gitea", parsed.access_token, values);
    await setCredential("gitea", {
      token: parsed.access_token,
      refreshToken: parsed.refresh_token ?? "",
      login: giteaLogin,
      scopes: values.giteaScopes,
      obtainedAt: new Date().toISOString(),
    });
    markResult("gitea", "connected", giteaLogin ? `Connected as ${giteaLogin}` : "Gitea connected.", giteaLogin || null);
    return { ok: true, message: giteaLogin ? `Connected as ${giteaLogin}` : "Gitea connected." };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    markResult(entry.provider, "error", message, null);
    return { ok: false, message };
  }
}

/* ------------------------------------------------------- Callback listener */

let server: Server | null = null;
let boundPort = 0;

const PAGE = `<!doctype html><meta charset="utf-8"><title>Connector</title>
<style>body{font:15px/1.5 system-ui;margin:0;display:grid;place-items:center;height:100vh;background:#181B1A;color:#e8e8e8}div{text-align:center;max-width:32rem;padding:2rem}</style>
<div><h1>Connector</h1><p>%MESSAGE%</p><p>You can close this tab and return to Paseo.</p></div>`;

/** Start (or reuse) the callback listener. Idempotent per port. */
export async function ensureCallbackServer(port: number, values: () => Promise<ConnectorValues>): Promise<number> {
  if (server && boundPort === port) return boundPort;

  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }

  const instance = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const match = /^\/oauth\/callback\/(github|gitea|cloudflare)$/.exec(url.pathname);
      if (!match) {
        response.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      const provider = match[1] as ProviderId;
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const error = url.searchParams.get("error");

      const done = (message: string) => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE.replace("%MESSAGE%", message));
      };

      if (error) {
        markResult(provider, "error", `Provider returned ${error}`, null);
        done(`Login failed: ${error}`);
        return;
      }
      if (!code) {
        markResult(provider, "error", "The callback carried no code.", null);
        done("The callback carried no code.");
        return;
      }
      if (provider === "github") {
        done("GitHub uses the device flow; nothing to do here.");
        return;
      }

      const entry = consumeState(state);
      if (!entry || entry.provider !== provider) {
        markResult(provider, "error", "Unknown or expired login state.", null);
        done("Unknown or expired login state. Start the login again from Paseo.");
        return;
      }
      const current = await values();
      const result = await exchange(current, entry, code);
      done(result.message);
    })().catch((error: unknown) => {
      try {
        response.writeHead(500, { "Content-Type": "text/plain" }).end("Callback failed");
      } catch {
        // response already sent
      }
      markResult("github", "error", String(error), null);
    });
  });

  await new Promise<void>((resolve, reject) => {
    instance.once("error", reject);
    instance.listen(port, "0.0.0.0", () => resolve());
  });
  server = instance;
  boundPort = port;
  return port;
}
