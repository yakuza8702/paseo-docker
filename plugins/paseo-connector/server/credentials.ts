/**
 * Credential REFERENCES only.
 *
 * A provider alias maps to a reference NAME such as `GITHUB_TOKEN`. That name
 * is configuration and lives in the plugin settings; the value is resolved once
 * per operation:
 *
 *   1. `$PASEO_HOME/.credential.yaml` under `refs:`   → source `file`
 *   2. the daemon process environment                  → source `env`
 *   3. `<agent-cwd>/.env`                              → source `project-env`
 *   4. `$PASEO_HOME/.env`                              → source `user-env`
 *
 * The previous `$DSH_HOME/.credentials.yaml` is read only until the Paseo
 * document exists; migration copies the connector's configured references once
 * and leaves the old file untouched.
 *
 * This module is the only place a value enters the plugin. It is handed
 * straight to one request's Authorization header, never returned to a route,
 * tool, log, or the page, and never described — no mask, no length, no prefix.
 *
 * OAuth logins write the access token and (when one is issued) the refresh
 * token through {@link setSecret}, into the managed YAML file with mode 0600.
 * The file is rewritten atomically and unrelated top-level sections are kept.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export type ProviderId = "github" | "gitea" | "cloudflare";

export const PROVIDERS: readonly ProviderId[] = ["github", "cloudflare", "gitea"];

export const DEFAULT_REFS: Record<ProviderId, string> = {
  github: "GITHUB_TOKEN",
  cloudflare: "CLOUDFLARE_API_TOKEN",
  gitea: "GITEA_TOKEN",
};

export const DEFAULT_REFRESH_REFS: Record<ProviderId, string> = {
  github: "GITHUB_REFRESH_TOKEN",
  cloudflare: "CLOUDFLARE_REFRESH_TOKEN",
  gitea: "GITEA_REFRESH_TOKEN",
};

export const DEFAULT_CLIENT_SECRET_REF = "GITEA_CLIENT_SECRET";

/** Alias grammar: a stable key inside one provider's alias map. */
export const ALIAS_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** The seam's CredentialRef grammar. */
export const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const PROVIDER_SET = new Set<string>(PROVIDERS);

export interface ProviderReferenceConfig {
  defaultAlias?: string;
  credentialRef?: string;
  aliases?: Record<string, string>;
  refreshCredentialRef?: string;
  refreshAliases?: Record<string, string>;
}

export interface ConnectorReferenceConfig {
  github?: ProviderReferenceConfig & { clientSecretRef?: string };
  cloudflare?: ProviderReferenceConfig;
  gitea?: ProviderReferenceConfig & { clientSecretRef?: string };
}

export class StoreUnavailableError extends Error {
  readonly code = "CONNECTOR_STORE_UNAVAILABLE";
  constructor(message = "the credential store is unavailable") {
    super(message);
    this.name = "StoreUnavailableError";
  }
}

export function isProvider(value: unknown): value is ProviderId {
  return typeof value === "string" && PROVIDER_SET.has(value);
}

export function assertProvider(value: unknown): ProviderId {
  const provider = String(value ?? "").toLowerCase();
  if (!isProvider(provider)) {
    const error = new TypeError(`unknown provider "${provider}"; expected one of ${PROVIDERS.join(", ")}`);
    (error as Error & { code?: string }).code = "CONNECTOR_BAD_REQUEST";
    throw error;
  }
  return provider;
}

export function isRefName(value: unknown): value is string {
  return typeof value === "string" && REF_PATTERN.test(value);
}

export function assertRefName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!isRefName(name)) {
    const error = new TypeError(
      "credential reference must be a name like GITHUB_TOKEN (letters, digits, underscore; not starting with a digit)",
    );
    (error as Error & { code?: string }).code = "CONNECTOR_BAD_REQUEST";
    throw error;
  }
  return name;
}

export function assertAlias(value: unknown): string {
  const alias = typeof value === "string" ? value.trim() : "";
  if (!ALIAS_PATTERN.test(alias)) {
    const error = new TypeError(
      "alias must be lowercase letters, digits or dashes (1-32 chars, starting alphanumeric)",
    );
    (error as Error & { code?: string }).code = "CONNECTOR_BAD_REQUEST";
    throw error;
  }
  return alias;
}

/** The alias one call addresses; an empty value means the provider default. */
export function aliasNameOf(config: ConnectorReferenceConfig | undefined, provider: ProviderId, alias?: string): string {
  if (alias !== undefined && alias !== "") return assertAlias(alias);
  return config?.[provider]?.defaultAlias?.trim() || "default";
}

export function refNameOf(
  config: ConnectorReferenceConfig | undefined,
  provider: ProviderId,
  alias?: string,
): string {
  const section = config?.[provider] ?? {};
  const name = aliasNameOf(config, provider, alias);
  if (name === (section.defaultAlias?.trim() || "default")) {
    const configured = section.credentialRef;
    return isRefName(configured) ? configured : DEFAULT_REFS[provider];
  }
  const mapped = section.aliases?.[name];
  return isRefName(mapped) ? mapped : "";
}

export function requireRefName(
  config: ConnectorReferenceConfig | undefined,
  provider: ProviderId,
  alias?: string,
): string {
  const name = refNameOf(config, provider, alias);
  if (name === "") {
    const error = new TypeError(
      `alias "${alias}" has no credential reference; set one on the Connector page`,
    );
    (error as Error & { code?: string }).code = "CONNECTOR_NO_TOKEN";
    throw error;
  }
  return name;
}

export function refreshRefNameOf(
  config: ConnectorReferenceConfig | undefined,
  provider: ProviderId,
  alias?: string,
): string {
  const section = config?.[provider] ?? {};
  const name = aliasNameOf(config, provider, alias);
  if (name === (section.defaultAlias?.trim() || "default")) {
    const configured = section.refreshCredentialRef;
    return isRefName(configured) ? configured : DEFAULT_REFRESH_REFS[provider];
  }
  const mapped = section.refreshAliases?.[name];
  return isRefName(mapped) ? mapped : "";
}

export function clientSecretRefName(config: ConnectorReferenceConfig | undefined): string {
  const configured = config?.gitea?.clientSecretRef;
  return isRefName(configured) ? configured : DEFAULT_CLIENT_SECRET_REF;
}

/* ------------------------------------------------------------------ paths */

export function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PASEO_HOME?.trim();
  return configured && configured.length > 0 ? configured : path.join(homedir(), ".paseo");
}

/** Where managed references live; this path is shown on the page, never a value. */
export function storePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(paseoHome(env), ".credential.yaml");
}

function userEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(paseoHome(env), ".env");
}

/** The previous manifest's ambient fallback; read-only, kept for migrations. */
function legacyDshEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  const home = configured && configured.length > 0 ? configured : path.join(homedir(), ".dsh");
  return path.join(home, ".env");
}

/** The previous DSH credential document; never written by this plugin. */
export function legacyDshStorePath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.DSH_HOME?.trim();
  const home = configured && configured.length > 0 ? configured : path.join(homedir(), ".dsh");
  return path.join(home, ".credentials.yaml");
}

function projectEnvPath(projectDir?: string): string {
  return path.join(projectDir && projectDir.trim() !== "" ? projectDir : process.cwd(), ".env");
}

/** The first Paseo port's raw JSON store; never written by this plugin. */
export function legacyStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(paseoHome(env), "plugin-connector", "credentials.json");
}

/* -------------------------------------------------------------- YAML read */

function stripInlineComment(value: string): string {
  // A `#` starts a comment only when preceded by whitespace and outside quotes.
  let quote: "'" | '"' | "" = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (quote === "") {
      if (char === "'" || char === '"') quote = char;
      else if (char === "#" && (index === 0 || /\s/u.test(value[index - 1] ?? ""))) {
        return value.slice(0, index).trimEnd();
      }
    } else if (char === quote) {
      if (quote === "'" && value[index + 1] === "'") {
        index += 1;
        continue;
      }
      if (quote === '"' && value[index - 1] === "\\") continue;
      quote = "";
    }
  }
  return value;
}

function unquoteYaml(raw: string): string | undefined {
  const value = stripInlineComment(raw).trim();
  if (value === "" || value === "~" || value === "null" || value === "Null" || value === "NULL") return undefined;
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * Parse the `refs:` mapping of a credentials document. The parser is
 * intentionally small: a top-level `refs:` block of scalar values, or a flat
 * top-level map for older hand-written files. It never throws on a malformed
 * line; an unreadable document is an empty map.
 */
export function parseCredentialDocument(text: string): Map<string, string> {
  const refs = new Map<string, string>();
  const source = String(text ?? "").replace(/^\uFEFF/u, "");
  if (source.trim() === "") return refs;

  const trimmed = source.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { refs?: Record<string, unknown> } | Record<string, unknown>;
      const table = (parsed as { refs?: Record<string, unknown> }).refs ?? parsed;
      for (const [key, value] of Object.entries(table ?? {})) {
        if (isRefName(key) && typeof value === "string" && value !== "") refs.set(key, value);
      }
      return refs;
    } catch {
      return refs;
    }
  }

  let inRefs = false;
  let topLevel: Map<string, string> | null = new Map();
  for (const line of source.split(/\r?\n/u)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const refsMatch = /^refs\s*:\s*(.*)$/u.exec(line);
    if (refsMatch) {
      inRefs = true;
      topLevel = null;
      const inline = refsMatch[1]?.trim() ?? "";
      if (inline.startsWith("{")) {
        try {
          const parsed = JSON.parse(inline) as Record<string, unknown>;
          for (const [key, value] of Object.entries(parsed)) {
            if (isRefName(key) && typeof value === "string" && value !== "") refs.set(key, value);
          }
        } catch {
          // An unreadable inline map is ignored; a later line may still be usable.
        }
      }
      continue;
    }
    const indented = /^\s+/u.test(line);
    if (!indented) {
      if (inRefs) inRefs = false;
      if (topLevel !== null) {
        const top = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/u.exec(line);
        if (top && top[2].trim() !== "") {
          const value = unquoteYaml(top[2]);
          if (value !== undefined) topLevel.set(top[1], value);
        }
      }
      continue;
    }
    if (!inRefs) continue;
    const match = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const value = unquoteYaml(match[2]);
    if (value !== undefined && value !== "") refs.set(match[1], value);
  }
  // Flat hand-written files are a convenience only when no `refs:` block exists.
  if (refs.size === 0 && topLevel !== null) {
    for (const [key, value] of topLevel) refs.set(key, value);
  }
  return refs;
}

function quoteYaml(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

/** Rewrite only the `refs:` block, preserving unrelated sections verbatim. */
export function rewriteRefsBlock(original: string, refs: Map<string, string>): string {
  const entries = [...refs.entries()]
    .filter(([key, value]) => isRefName(key) && value !== "")
    .sort(([left], [right]) => left.localeCompare(right));
  const block = ["refs:", ...entries.map(([key, value]) => `  ${key}: ${quoteYaml(value)}`)].join("\n");
  const source = String(original ?? "").replace(/^\uFEFF/u, "");
  if (source.trim() === "") return `${block}\n`;

  const lines = source.split(/\r?\n/u);
  const start = lines.findIndex((line) => /^refs\s*:/u.test(line));
  if (start === -1) {
    const body = source.trimEnd();
    return body === "" ? `${block}\n` : `${body}\n${block}\n`;
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (!/^\s+/u.test(line)) {
      end = index;
      break;
    }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  const next = [...before, ...block.split("\n"), ...after].join("\n");
  return next.endsWith("\n") ? next : `${next}\n`;
}

/* ------------------------------------------------------------- YAML write */

let writeQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => undefined);
  return next;
}

/**
 * READ FOR WRITING. A missing file is an empty store; every other failure is
 * fatal for the write. Treating an unreadable document as empty would replace
 * a user's whole credentials file with only the one value being written.
 */
async function readManagedDocumentStrict(): Promise<{
  exists: boolean;
  raw: string;
  refs: Map<string, string>;
}> {
  try {
    const raw = await readFile(storePath(), "utf8");
    return { exists: true, raw, refs: parseCredentialDocument(raw) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, raw: "", refs: new Map() };
    }
    throw new StoreUnavailableError("the credential document could not be read; no write was attempted");
  }
}

/**
 * Tolerant read for resolution. Presence matters: once the Paseo document
 * exists, the old DSH file is never consulted, so a Logout cannot be undone by
 * a stale migration source.
 */
async function readManagedDocument(): Promise<{
  exists: boolean;
  raw: string;
  refs: Map<string, string>;
}> {
  try {
    const raw = await readFile(storePath(), "utf8");
    return { exists: true, raw, refs: parseCredentialDocument(raw) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { exists: false, raw: "", refs: new Map() };
    }
    // Unreadable, not absent: do not fall back to an older store and do not
    // pretend the reference is unresolved for a write.
    return { exists: true, raw: "", refs: new Map() };
  }
}

async function readLegacyDshRefs(): Promise<Map<string, string> | undefined> {
  try {
    return parseCredentialDocument(await readFile(legacyDshStorePath(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    return undefined;
  }
}

async function writeManagedRefs(refs: Map<string, string>, rawDocument?: string): Promise<void> {
  const target = storePath();
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const raw = rawDocument ?? (await readManagedDocumentStrict()).raw;
  const body = rewriteRefsBlock(raw, refs);
  const temporary = path.join(dir, `.credentials.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  await writeFile(temporary, body, { mode: 0o600 });
  await chmod(temporary, 0o600).catch(() => undefined);
  await rename(temporary, target);
  await chmod(target, 0o600).catch(() => undefined);
}

/* -------------------------------------------------------------- env read */

export function parseEnvDocument(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of String(text ?? "").split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) continue;
    let value = match[2] ?? "";
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/gu, "\n").replace(/\\"/gu, '"').replace(/\\\\/gu, "\\");
      }
    } else {
      value = value.replace(/\s+#.*$/u, "").trim();
    }
    if (value !== "") values.set(match[1], value);
  }
  return values;
}

async function readEnv(pathname: string): Promise<Map<string, string> | undefined> {
  try {
    return parseEnvDocument(await readFile(pathname, "utf8"));
  } catch {
    return undefined;
  }
}

/* --------------------------------------------------------------- resolve */

export interface ResolvedReference {
  value: string;
  source: "file" | "env" | "user-env" | "project-env";
}

export interface ReferenceState {
  credentialRef: string;
  resolved: boolean;
  source?: string;
}

/** Resolve a reference to its value and source layer. Per call, never cached. */
export async function resolveReference(ref: string, projectDir?: string): Promise<ResolvedReference | undefined> {
  if (!isRefName(ref)) return undefined;
  const managed = await readManagedDocument();
  const fromFile = managed.refs.get(ref);
  if (fromFile !== undefined && fromFile !== "") return { value: fromFile, source: "file" };

  // Only before the Paseo document exists (or if it was removed) may the old
  // DSH document answer a read. Once the new file exists, it is authoritative.
  if (!managed.exists) {
    const legacy = await readLegacyDshRefs();
    const fromLegacy = legacy?.get(ref);
    if (fromLegacy !== undefined && fromLegacy !== "") return { value: fromLegacy, source: "file" };
  }

  const fromEnv = process.env[ref];
  if (typeof fromEnv === "string" && fromEnv !== "") return { value: fromEnv, source: "env" };

  // Ambient fallback order: the calling project's `.env`, then the Paseo home
  // `.env`, then the retired DSH home `.env` for an un-migrated deployment.
  const projectEnv = await readEnv(projectEnvPath(projectDir));
  const fromProject = projectEnv?.get(ref);
  if (fromProject !== undefined && fromProject !== "") return { value: fromProject, source: "project-env" };

  const userEnv = await readEnv(userEnvPath());
  const fromUser = userEnv?.get(ref);
  if (fromUser !== undefined && fromUser !== "") return { value: fromUser, source: "user-env" };

  const legacyUserEnv = await readEnv(legacyDshEnvPath());
  const fromLegacyUser = legacyUserEnv?.get(ref);
  if (fromLegacyUser !== undefined && fromLegacyUser !== "") return { value: fromLegacyUser, source: "user-env" };

  return undefined;
}

/** Resolve a reference to its VALUE. The only read path. */
export async function resolveSecret(ref: string, projectDir?: string): Promise<string | undefined> {
  return (await resolveReference(ref, projectDir))?.value;
}

/** The non-secret status of a reference. Never a value, mask or length. */
export async function describeCredential(ref: string, projectDir?: string): Promise<ReferenceState> {
  const resolved = await resolveReference(ref, projectDir);
  return {
    credentialRef: ref,
    resolved: resolved !== undefined,
    ...(resolved === undefined ? {} : { source: resolved.source }),
  };
}

/* --------------------------------------------------------------- writes */

/** Store one value under one reference. Atomic, mode 0600. */
export async function setSecret(ref: string, value: string): Promise<string> {
  const name = assertRefName(ref);
  if (typeof value !== "string" || value === "") {
    const error = new TypeError("a non-empty credential value is required");
    (error as Error & { code?: string }).code = "CONNECTOR_BAD_REQUEST";
    throw error;
  }
  await serialized(async () => {
    const { raw, refs } = await readManagedDocumentStrict();
    refs.set(name, value);
    await writeManagedRefs(refs, raw);
  });
  return name;
}

/** Remove one value from the managed file. Ambient layers may still resolve. */
export async function unsetSecret(ref: string): Promise<string> {
  const name = assertRefName(ref);
  await serialized(async () => {
    const { raw, refs } = await readManagedDocumentStrict();
    if (!refs.has(name)) return;
    refs.delete(name);
    await writeManagedRefs(refs, raw);
  });
  return name;
}

/** Redact a value from text that is about to leave the plugin. */
export function redact(value: unknown, secret?: string): string {
  const text = typeof value === "string" ? value : String(value ?? "");
  if (typeof secret !== "string" || secret === "") return text;
  return text.split(secret).join("***");
}

/* ------------------------------------------------- legacy Paseo migration */

interface LegacyCredential {
  token?: unknown;
  refreshToken?: unknown;
}

interface LegacyStore {
  github?: LegacyCredential | null;
  gitea?: LegacyCredential | null;
  cloudflare?: LegacyCredential | null;
}

/** Every reference this connector's configuration actually names. */
function configuredReferenceNames(config?: ConnectorReferenceConfig): Set<string> {
  const wanted = new Set<string>();
  const add = (value: string): void => {
    if (isRefName(value)) wanted.add(value);
  };
  for (const provider of PROVIDERS) {
    add(refNameOf(config, provider));
    add(refreshRefNameOf(config, provider));
    const section = config?.[provider];
    for (const alias of Object.keys(section?.aliases ?? {})) {
      add(refNameOf(config, provider, alias));
      add(refreshRefNameOf(config, provider, alias));
    }
  }
  add(clientSecretRefName(config));
  const githubClientSecret = config?.github?.clientSecretRef;
  if (isRefName(githubClientSecret)) add(githubClientSecret);
  return wanted;
}

/**
 * One-time copy of the previous credential stores into the Paseo document.
 *
 * The trigger is the ABSENCE of `/home/paseo/.paseo/.credential.yaml`. Once
 * that file exists it is authoritative forever: the old DSH YAML and the first
 * Paseo port's JSON are never consulted again. That is what makes Logout
 * survive a restart instead of being undone by a second migration pass.
 *
 * The old files are deliberately left in place (mode and values untouched), so
 * an operator can recover them. If the new document already exists, no legacy
 * source is read and no conflict can overwrite it.
 */
export async function migrateLegacyCredentials(
  config?: ConnectorReferenceConfig,
): Promise<{ access: number; refresh: number; removedLegacy: boolean }> {
  let managed: { exists: boolean; raw: string; refs: Map<string, string> };
  try {
    managed = await readManagedDocumentStrict();
  } catch {
    // Unreadable is not absent: never replace it, and never fall through to a
    // legacy source that could resurrect a credential.
    return { access: 0, refresh: 0, removedLegacy: false };
  }
  if (managed.exists) return { access: 0, refresh: 0, removedLegacy: false };

  const legacyDsh = await readLegacyDshRefs();
  if (legacyDsh === undefined) {
    // The old document exists but could not be read. Do not create the new one
    // from a partial picture; the resolver keeps its old-file fallback.
    return { access: 0, refresh: 0, removedLegacy: false };
  }

  let parsed: LegacyStore | undefined;
  const legacyJsonPath = legacyStorePath();
  try {
    const root: unknown = JSON.parse(await readFile(legacyJsonPath, "utf8"));
    if (root === null || typeof root !== "object" || Array.isArray(root)) {
      // `JSON.parse("null")`, an array or a scalar is not a store; do not create
      // a new document that would silently omit it.
      return { access: 0, refresh: 0, removedLegacy: false };
    }
    parsed = root as LegacyStore;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // A malformed old JSON file must not be silently discarded by creating a
      // new store that omits its tokens.
      return { access: 0, refresh: 0, removedLegacy: false };
    }
  }

  const wanted = configuredReferenceNames(config);
  const refs = new Map<string, string>();
  let access = 0;
  let refresh = 0;
  const add = (ref: string, value: string): void => {
    if (!isRefName(ref) || value === "" || refs.has(ref)) return;
    refs.set(ref, value);
    if (/_REFRESH_TOKEN$/u.test(ref)) refresh += 1;
    else access += 1;
  };

  /**
   * The retired JSON store used to sit BELOW the ambient layers. Copying its
   * token into the new authoritative file would invert that precedence, so a
   * JSON value is skipped when the environment (or a `.env`) already supplies
   * that reference. The DSH YAML source did not have that ordering, so it is
   * copied first and wins a conflict.
   */
  const ambientSupplies = async (ref: string): Promise<boolean> => {
    if (typeof process.env[ref] === "string" && process.env[ref] !== "") return true;
    for (const envPath of [projectEnvPath(), userEnvPath(), legacyDshEnvPath()]) {
      const env = await readEnv(envPath);
      const value = env?.get(ref);
      if (value !== undefined && value !== "") return true;
    }
    return false;
  };

  // The DSH file is the newer of the two legacy sources, so it wins a conflict.
  // Copy ONLY references this connector's aliases/refresh/client-secret config
  // names; an unrelated credential in the shared vault stays out of Paseo.
  for (const [ref, value] of legacyDsh) {
    if (wanted.has(ref)) add(ref, value);
  }

  if (parsed !== undefined) {
    for (const provider of PROVIDERS) {
      const entry = parsed[provider];
      if (entry === null || entry === undefined) continue;
      const token = typeof entry.token === "string" ? entry.token : "";
      const refreshToken = typeof entry.refreshToken === "string" ? entry.refreshToken : "";
      const tokenRef = refNameOf(config, provider) || DEFAULT_REFS[provider];
      const refreshRef = refreshRefNameOf(config, provider) || DEFAULT_REFRESH_REFS[provider];
      if (token !== "" && wanted.has(tokenRef) && !(await ambientSupplies(tokenRef))) add(tokenRef, token);
      if (refreshToken !== "" && wanted.has(refreshRef) && !(await ambientSupplies(refreshRef))) {
        add(refreshRef, refreshToken);
      }
    }
  }

  if (refs.size === 0) return { access: 0, refresh: 0, removedLegacy: false };
  try {
    await writeManagedRefs(refs, "");
  } catch {
    return { access: 0, refresh: 0, removedLegacy: false };
  }
  return { access, refresh, removedLegacy: false };
}
