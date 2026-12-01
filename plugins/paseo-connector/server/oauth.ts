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
import {
  callbackPath,
  callbackProviderFromPath,
  connectorCallbackUri,
  parseCallbackQuery,
  type CallbackProvider,
  type CallbackStyle,
} from "../shared/callbacks";
import {
  aliasNameOf,
  clientSecretRefName,
  refNameOf,
  refreshRefNameOf,
  resolveSecret,
  setSecret,
  type ProviderId,
} from "./credentials";

const STATE_TTL_MS = 10 * 60 * 1000;

/** Node exposes AbortSignal.timeout; the ambient DOM type in this project does not. */
function signalTimeout(ms: number): AbortSignal {
  return (AbortSignal as unknown as { timeout(milliseconds: number): AbortSignal }).timeout(ms);
}
const STATE_CAPACITY = 16;

interface PendingRedirect {
  provider: ProviderId;
  alias: string;
  state: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
  clientSecretRef: string;
  epoch: number;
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
const authEpoch = new Map<ProviderId, number>();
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
    signal: signalTimeout(20_000),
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

export async function pollGithubDevice(
  clientId: string,
  values: ConnectorValues,
  alias?: string,
): Promise<{ status: "pending" | "connected" | "error"; message: string; login: string | null }> {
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
    signal: signalTimeout(20_000),
  });
  const text = await response.text();
  let body: { access_token?: string; refresh_token?: string; scope?: string; error?: string; error_description?: string };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return { status: "error", message: text.slice(0, 300), login: null };
  }

  if (body.access_token) {
    // Logout may have dropped this flow while the token request was in flight.
    if (pendingDevices.get("github") !== entry) {
      return { status: "error", message: "Login was cancelled.", login: null };
    }
    const login = await fetchGithubLogin(body.access_token);
    if (pendingDevices.get("github") !== entry) {
      return { status: "error", message: "Login was cancelled.", login: null };
    }
    const ref = refNameOf(values, "github", alias);
    if (ref !== "") await setSecret(ref, body.access_token);
    const refreshRef = refreshRefNameOf(values, "github", alias);
    if (body.refresh_token && refreshRef !== "") await setSecret(refreshRef, body.refresh_token);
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
      signal: signalTimeout(15_000),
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
      const cfBase = (values.cloudflare.apiBase || values.cloudflareApiBase).trim().replace(/\/$/, "") || "https://api.cloudflare.com";
      const response = await fetch(`${cfBase}/client/v4/user`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: signalTimeout(15_000),
      });
      if (!response.ok) return "";
      const body = (await response.json()) as { result?: { email?: string; username?: string } };
      return body.result?.email ?? body.result?.username ?? "";
    }
    if (provider === "gitea") {
      const base = (values.gitea.apiBase || values.giteaBaseUrl).trim().replace(/\/$/, "").replace(/\/api\/v1$/u, "");
      const response = await fetch(`${base}/api/v1/user`, {
        headers: { Authorization: `token ${token}`, Accept: "application/json" },
        signal: signalTimeout(15_000),
      });
      if (!response.ok) return "";
      const body = (await response.json()) as { login?: string; full_name?: string };
      return body.login ?? body.full_name ?? "";
    }
    const response = await fetch("https://api.github.com/user", {
      headers: { Authorization: `token ${token}`, Accept: "application/vnd.github+json", "User-Agent": "paseo-connector-plugin" },
      signal: signalTimeout(15_000),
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

/** Abandon every pending flow for one provider (Logout / a fresh Login press). */
export function abortProvider(provider: ProviderId): void {
  authEpoch.set(provider, (authEpoch.get(provider) ?? 0) + 1);
  watches.delete(provider);
  pendingDevices.delete(provider);
  lastResult.delete(provider);
  for (const [state, entry] of pendingRedirects) {
    if (entry.provider === provider) pendingRedirects.delete(state);
  }
}

export function watchStatus(provider: ProviderId): WatchState | null {
  return watches.get(provider) ?? null;
}

export async function beginGithubWatch(values: ConnectorValues, alias?: string): Promise<DeviceStart> {
  // A press while a login is already in flight must not mint a second code: the
  // user would approve the one on screen while the watcher polled the new one,
  // and the approval would look like it did nothing.
  const existing = watches.get("github");
  if (existing && existing.status === "pending" && existing.start && Date.now() - existing.startedAt < 10 * 60 * 1000) {
    return existing.start;
  }

  const clientId = (values.githubDeviceClientId || values.githubClientId).trim();
  const start = await startGithubDevice(clientId, values.githubRequestedScopes.trim() || values.githubScopes.trim() || "repo workflow");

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
      const result = await pollGithubDevice(clientId, values, alias);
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

export function callbackStyleOf(values: ConnectorValues, provider: ProviderId): CallbackStyle {
  const selected = provider === "gitea"
    ? values.giteaCallbackStyle
    : provider === "cloudflare"
      ? values.cloudflareCallbackStyle
      : "";
  if (selected === "legacy" || selected === "dsh") return selected;
  // Auto: a listener-only install uses the DSH-compatible path (the listener
  // answers it); an explicit page origin keeps the legacy path Paseo serves.
  const origin = provider === "gitea"
    ? values.giteaCallbackOrigin
    : provider === "cloudflare"
      ? values.cloudflareCallbackOrigin
      : "";
  return origin.trim() === "" ? "dsh" : "legacy";
}

export function callbackBase(values: ConnectorValues, provider?: ProviderId): string {
  // A provider-specific override is authoritative. Clearing it falls back to
  // the verified listener origin, never to the retired shared override.
  const specific = provider === "gitea"
    ? values.giteaCallbackOrigin
    : provider === "cloudflare"
      ? values.cloudflareCallbackOrigin
      : "";
  const origin = (specific || "").trim().replace(/\/$/, "");
  if (origin.length > 0) return origin;
  return `http://127.0.0.1:${values.oauthPort}`;
}

export function callbackUrlFor(values: ConnectorValues, provider: ProviderId): string {
  if (provider === "github") return `${callbackBase(values, provider)}${callbackPath("gitea", "legacy")}`;
  return `${callbackBase(values, provider)}${callbackPath(provider as CallbackProvider, callbackStyleOf(values, provider))}`;
}

/**
 * The exact redirect URI for one attempt. A browser-supplied origin wins for
 * this attempt only, and the style is fixed at start so the token exchange
 * repeats the same URI even if settings change meanwhile.
 */
export function redirectUriForAttempt(
  values: ConnectorValues,
  provider: ProviderId,
  origin?: string,
  style?: CallbackStyle,
): string {
  const text = typeof origin === "string" ? origin.trim().replace(/\/+$/u, "") : "";
  if (text === "") return callbackUrlFor(values, provider);
  if (!/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/u.test(text)) {
    throw new TypeError("redirect origin must be an origin only, e.g. https://paseo.example.com");
  }
  const chosen = style === "legacy" || style === "dsh" ? style : callbackStyleOf(values, provider);
  return connectorCallbackUri(text, provider as CallbackProvider, chosen);
}

export interface RedirectStart {
  authorizeUrl: string;
  redirectUri: string;
}

export function startCloudflare(values: ConnectorValues, challenge: string, state: string, redirectUri: string): string {
  const scopes = (values.cloudflareOAuthScopes || values.cloudflareScopes).trim();
  const query = new URLSearchParams({
    client_id: (values.cloudflareOAuthClientId || values.cloudflareClientId).trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (scopes.length > 0) query.set("scope", scopes);
  const origin = (values.cloudflare.oauthBase || "https://dash.cloudflare.com").trim().replace(/\/$/, "");
  return `${origin}/oauth2/auth?${query.toString()}`;
}

export function startGitea(values: ConnectorValues, state: string, redirectUri: string): string {
  const base = (values.gitea.apiBase || values.giteaBaseUrl).trim().replace(/\/$/, "").replace(/\/api\/v1$/u, "");
  const query = new URLSearchParams({
    client_id: (values.giteaOAuthClientId || values.giteaClientId).trim(),
    redirect_uri: redirectUri,
    response_type: "code",
    state,
  });
  const scopes = (values.giteaScopes || "").trim();
  if (scopes.length > 0) query.set("scope", scopes);
  return `${base}/login/oauth/authorize?${query.toString()}`;
}

export function beginRedirect(
  values: ConnectorValues,
  provider: ProviderId,
  redirectUri: string,
  alias?: string,
): { authorizeUrl: string } {
  prune();
  const state = randomState();
  const { verifier, challenge } = pkcePair();
  const clientId = provider === "cloudflare"
    ? (values.cloudflareOAuthClientId || values.cloudflareClientId).trim()
    : (values.giteaOAuthClientId || values.giteaClientId).trim();
  const clientSecretRef = clientSecretRefName(values);

  if (clientId.length === 0) throw new Error(`${provider} has no client id configured.`);
  if (provider === "gitea" && (values.gitea.apiBase || values.giteaBaseUrl).trim().length === 0) throw new Error("gitea needs its base URL.");

  // A new attempt must not be answered by the PREVIOUS attempt's verdict.
  lastResult.delete(provider);
  pendingRedirects.set(state, {
    provider,
    alias: aliasNameOf(values, provider, alias),
    state,
    verifier,
    redirectUri,
    clientId,
    clientSecretRef,
    epoch: authEpoch.get(provider) ?? 0,
    createdAt: Date.now(),
  });

  const authorizeUrl =
    provider === "cloudflare" ? startCloudflare(values, challenge, state, redirectUri) : startGitea(values, state, redirectUri);
  return { authorizeUrl };
}

/**
 * Single-use state lookup scoped to the provider in the URL. A callback aimed
 * at the wrong provider must neither authenticate nor consume the real entry.
 */
function consumeStateFor(provider: ProviderId, state: string): PendingRedirect | null {
  prune();
  const entry = pendingRedirects.get(state);
  if (!entry || entry.provider !== provider) return null;
  pendingRedirects.delete(state);
  return entry;
}

export async function completeRedirect(
  values: ConnectorValues,
  provider: ProviderId,
  code: string,
  state: string,
): Promise<{ ok: boolean; message: string }> {
  if (state.trim() === "") {
    return { ok: false, message: "The callback state is missing. Start the login again." };
  }
  const entry = consumeStateFor(provider, state.trim());
  if (!entry) {
    return { ok: false, message: "Unknown or expired login state. Start the login again." };
  }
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
      const cfOauthOrigin = (values.cloudflare.oauthBase || "https://dash.cloudflare.com").trim().replace(/\/$/, "");
      const response = await fetch(`${cfOauthOrigin}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: body.toString(),
        signal: signalTimeout(20_000),
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`cloudflare token ${response.status}: ${text.slice(0, 300)}`);
      const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string; scope?: string; error_description?: string };
      if (!parsed.access_token) throw new Error(parsed.error_description ?? "Cloudflare returned no access token");
      if ((authEpoch.get("cloudflare") ?? 0) !== entry.epoch) {
        return { ok: false, message: "Login was cancelled." };
      }
      const cfLogin = await fetchAccountName("cloudflare", parsed.access_token, values);
      const cfRef = refNameOf(values, "cloudflare", entry.alias);
      if (cfRef !== "") await setSecret(cfRef, parsed.access_token);
      const cfRefreshRef = refreshRefNameOf(values, "cloudflare", entry.alias);
      if (parsed.refresh_token && cfRefreshRef !== "") await setSecret(cfRefreshRef, parsed.refresh_token);
      markResult("cloudflare", "connected", cfLogin ? `Connected as ${cfLogin}` : "Cloudflare connected.", cfLogin || null);
      return { ok: true, message: cfLogin ? `Connected as ${cfLogin}` : "Cloudflare connected." };
    }

    const base = (values.gitea.apiBase || values.giteaBaseUrl).trim().replace(/\/$/, "").replace(/\/api\/v1$/u, "");
    const clientSecret = await resolveSecret(entry.clientSecretRef);
    if (clientSecret === undefined) {
      throw new Error(
        `the Gitea client secret reference ${entry.clientSecretRef} does not resolve; store it in Paseo and try again`,
      );
    }
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: entry.clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: entry.redirectUri,
    });
    const response = await fetch(`${base}/login/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
      signal: signalTimeout(20_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`gitea token ${response.status}: ${text.slice(0, 300)}`);
    const parsed = JSON.parse(text) as { access_token?: string; refresh_token?: string; error_description?: string };
    if (!parsed.access_token) throw new Error(parsed.error_description ?? "Gitea returned no access token");
    if ((authEpoch.get("gitea") ?? 0) !== entry.epoch) {
      return { ok: false, message: "Login was cancelled." };
    }
    const giteaLogin = await fetchAccountName("gitea", parsed.access_token, values);
    const giteaRef = refNameOf(values, "gitea", entry.alias);
    if (giteaRef !== "") await setSecret(giteaRef, parsed.access_token);
    const giteaRefreshRef = refreshRefNameOf(values, "gitea", entry.alias);
    if (parsed.refresh_token && giteaRefreshRef !== "") await setSecret(giteaRefreshRef, parsed.refresh_token);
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

/** Stop the listener (plugin cleanup and tests). */
export async function stopCallbackServer(): Promise<void> {
  if (server === null) return;
  const current = server;
  server = null;
  boundPort = 0;
  await new Promise<void>((resolve) => current.close(() => resolve()));
}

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
      const callbackProvider = callbackProviderFromPath(url.pathname);
      if (callbackProvider === null) {
        response.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
        return;
      }
      const provider = callbackProvider as ProviderId;
      const query = parseCallbackQuery(url.search);
      const code = query.code;
      const state = query.state;
      const error = query.error;
      const errorDescription = query.errorDescription;

      const done = (message: string) => {
        const safe = String(message)
          .replace(/&/gu, "&amp;")
          .replace(/</gu, "&lt;")
          .replace(/>/gu, "&gt;")
          .replace(/"/gu, "&quot;");
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE.replace("%MESSAGE%", safe));
      };

      const attempt = state === "" ? null : consumeStateFor(provider, state);

      if (error) {
        // Only a state-authenticated callback may change the polled result. A
        // hand-visited or stale URL still gets a diagnostic page.
        if (attempt !== null) {
          markResult(provider, "error", `Provider returned ${error}`, null);
        }
        done(`Login failed: ${error}${errorDescription === "" ? "" : `: ${errorDescription}`}`);
        return;
      }
      if (!code) {
        // A manual browser visit is not a login result. Never end an unrelated
        // active poll from this request.
        done("The callback carried no code. This URL only completes a provider redirect.");
        return;
      }
      if (provider === "github") {
        done("GitHub uses the device flow; nothing to do here.");
        return;
      }
      if (attempt === null) {
        done("Unknown or expired login state. Start the login again from Paseo.");
        return;
      }
      const current = await values();
      const result = await exchange(current, attempt, code);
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
