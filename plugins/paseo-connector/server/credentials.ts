/**
 * Connector credential store.
 *
 * WHY A FILE AND NOT THE SETTINGS DOCUMENT
 * ----------------------------------------
 * Paseo's server-side settings API is read-only (`read`/`subscribe`); writes go
 * through an RPC the *client* calls. Routing an OAuth token through that path
 * would put it in the client's memory and on the wire, for no benefit. So the
 * server half owns its own store, exactly where the DSH bundle kept its half of
 * the pair: a file beside the daemon home, mode 0600, never returned by any RPC.
 *
 * A token value never leaves this module except into one `Authorization` header.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export type ProviderId = "github" | "gitea" | "cloudflare";

export interface StoredCredential {
  token: string;
  refreshToken: string;
  login: string;
  scopes: string;
  obtainedAt: string;
}

export type CredentialStore = Record<ProviderId, StoredCredential | null>;

const EMPTY: CredentialStore = { github: null, gitea: null, cloudflare: null };

function storeDir(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(home, "plugin-connector");
}

function storePath(): string {
  return path.join(storeDir(), "credentials.json");
}

/** Read the store. A missing or unparsable file is an empty store, never a throw. */
export async function loadCredentials(): Promise<CredentialStore> {
  try {
    const raw = await readFile(storePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<CredentialStore>;
    return {
      github: parsed.github ?? null,
      gitea: parsed.gitea ?? null,
      cloudflare: parsed.cloudflare ?? null,
    };
  } catch {
    return { ...EMPTY };
  }
}

/** Write the store atomically with 0600 permissions. */
export async function saveCredentials(store: CredentialStore): Promise<void> {
  const dir = storeDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = storePath();
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
  await chmod(target, 0o600).catch(() => undefined);
}

export async function setCredential(provider: ProviderId, credential: StoredCredential | null): Promise<void> {
  const store = await loadCredentials();
  store[provider] = credential;
  await saveCredentials(store);
}

export async function clearCredential(provider: ProviderId): Promise<void> {
  await setCredential(provider, null);
}
