/**
 * OAuth callback paths shared by the server listener, the browser-facing
 * completion helper and the page preview.
 *
 * The new path is the DSH-compatible one the setup panel shows and the
 * authorize request sends (`/api/connector/oauth/<provider>/callback`). The
 * legacy path stays routeable so an OAuth application that registered the
 * first Paseo port's URI keeps working.
 */
export type CallbackProvider = "gitea" | "cloudflare";

export const CONNECTOR_CALLBACK_PREFIX = "/api/connector/oauth";
export const LEGACY_CALLBACK_PREFIX = "/oauth/callback";

export type CallbackStyle = "legacy" | "dsh";

export function callbackPath(provider: CallbackProvider, style: CallbackStyle = "legacy"): string {
  return style === "dsh"
    ? `${CONNECTOR_CALLBACK_PREFIX}/${provider}/callback`
    : `${LEGACY_CALLBACK_PREFIX}/${provider}`;
}

export function connectorCallbackPath(provider: CallbackProvider): string {
  return callbackPath(provider, "dsh");
}

export function legacyCallbackPath(provider: CallbackProvider): string {
  return callbackPath(provider, "legacy");
}

export function connectorCallbackUri(
  origin: string,
  provider: CallbackProvider,
  style: CallbackStyle = "legacy",
): string {
  return `${origin.replace(/\/+$/u, "")}${callbackPath(provider, style)}`;
}

/** Recognize both the current path and the legacy route. */
export function callbackProviderFromPath(pathname: string): CallbackProvider | null {
  const path = String(pathname ?? "").replace(/\/+$/u, "");
  const current = /^\/api\/connector\/oauth\/(gitea|cloudflare)\/callback$/u.exec(path);
  if (current !== null) return current[1] as CallbackProvider;
  const legacy = /^\/oauth\/callback\/(gitea|cloudflare)$/u.exec(path);
  if (legacy !== null) return legacy[1] as CallbackProvider;
  return null;
}

export interface CallbackQuery {
  code: string;
  state: string;
  error: string;
  errorDescription: string;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/gu, " "));
  } catch {
    return value;
  }
}

/** Parse a query string, or the query part of a pasted callback URL. */
export function parseCallbackQuery(input: string): CallbackQuery {
  const text = String(input ?? "").trim();
  const query = text.startsWith("?")
    ? text.slice(1)
    : text.includes("?")
      ? text.slice(text.indexOf("?") + 1)
      : text.includes("=")
        ? text
        : "";
  const values = new Map<string, string>();
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const index = pair.indexOf("=");
    const key = decode(index === -1 ? pair : pair.slice(0, index));
    const value = index === -1 ? "" : decode(pair.slice(index + 1));
    if (!values.has(key)) values.set(key, value);
  }
  return {
    code: values.get("code") ?? "",
    state: values.get("state") ?? "",
    error: values.get("error") ?? "",
    errorDescription: values.get("error_description") ?? "",
  };
}
