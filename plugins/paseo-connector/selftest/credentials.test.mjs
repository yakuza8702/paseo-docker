import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const {
  describeCredential,
  migrateLegacyCredentials,
  parseCredentialDocument,
  parseEnvDocument,
  resolveReference,
  rewriteRefsBlock,
  setSecret,
  storePath,
  unsetSecret,
} = await import("../server/credentials.ts");

async function home() {
  return mkdtemp(path.join(tmpdir(), "connector-refs-"));
}

function setEnv(homeDir, extra = {}) {
  process.env.DSH_HOME = homeDir;
  process.env.PASEO_HOME = path.join(homeDir, "paseo-home");
  for (const [key, value] of Object.entries(extra)) process.env[key] = value;
}

async function writeStore(homeDir, body) {
  await writeFile(storePath(), body, { mode: 0o600 });
}

async function writeLegacy(homeDir, value) {
  const dir = path.join(homeDir, "paseo-home", "plugin-connector");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "credentials.json"), JSON.stringify(value), { mode: 0o600 });
  return path.join(dir, "credentials.json");
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

test("parses refs and preserves unrelated sections when rewriting", async () => {
  const parsed = parseCredentialDocument([
    "version: 1",
    "refs:",
    "  GITHUB_TOKEN: 'ghp_example' # trailing comment",
    '  GITEA_TOKEN: "a\\nb"',
    "other:",
    "  keep: me",
    "",
  ].join("\n"));
  assert.equal(parsed.get("GITHUB_TOKEN"), "ghp_example");
  assert.equal(parsed.get("GITEA_TOKEN"), "a\nb");
  assert.equal(parsed.has("other"), false);

  const rewritten = rewriteRefsBlock("version: 1\nrefs:\n  OLD: 'x'\nkeep:\n  this: true\n", new Map([
    ["GITHUB_TOKEN", "new"],
  ]));
  assert.match(rewritten, /^version: 1$/m);
  assert.match(rewritten, /^keep:$/m);
  assert.match(rewritten, /^  this: true$/m);
  assert.doesNotMatch(rewritten, /OLD/);
  assert.match(rewritten, /^  GITHUB_TOKEN: 'new'$/m);
});

test("resolves file, env, project-env and user-env in that order", async () => {
  const dir = await home();
  setEnv(dir, { CONNECTOR_TEST_REF: "from-env" });
  await writeStore(dir, "refs:\n  CONNECTOR_TEST_REF: 'from-file'\n");
  await writeFile(path.join(dir, ".env"), "CONNECTOR_PROJECT_ONLY=user-wins\nCONNECTOR_USER_ONLY=user-only\n", {
    mode: 0o600,
  });
  const project = path.join(dir, "project");
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, ".env"), "CONNECTOR_PROJECT_ONLY=project-loses\nCONNECTOR_PROJECT_REF=project\n", { mode: 0o600 });

  assert.deepEqual(await resolveReference("CONNECTOR_TEST_REF"), { value: "from-file", source: "file" });
  assert.deepEqual(await resolveReference("CONNECTOR_PROJECT_ONLY", project), {
    value: "project-loses",
    source: "project-env",
  });
  assert.deepEqual(await resolveReference("CONNECTOR_PROJECT_REF", project), {
    value: "project",
    source: "project-env",
  });
  assert.deepEqual(await resolveReference("CONNECTOR_USER_ONLY", project), {
    value: "user-only",
    source: "user-env",
  });
  await unsetSecret("CONNECTOR_TEST_REF");
  assert.deepEqual(await resolveReference("CONNECTOR_TEST_REF"), { value: "from-env", source: "env" });
  delete process.env.CONNECTOR_TEST_REF;
});

test("writes atomically with 0600 and preserves other refs", async () => {
  const dir = await home();
  setEnv(dir);
  await writeStore(dir, "version: 1\nrefs:\n  OTHER: 'keep'\n");
  await setSecret("GITHUB_TOKEN", "secret-value");
  const raw = await readFile(storePath(), "utf8");
  assert.match(raw, /OTHER: 'keep'/);
  assert.match(raw, /GITHUB_TOKEN: 'secret-value'/);
  assert.equal((await stat(storePath())).mode & 0o777, 0o600);
  await unsetSecret("GITHUB_TOKEN");
  assert.doesNotMatch(await readFile(storePath(), "utf8"), /GITHUB_TOKEN/);
});

test("fails writes closed when the credential document cannot be read", async () => {
  const dir = await home();
  setEnv(dir);
  await writeStore(dir, "refs:\n  OTHER: 'keep'\n");
  await chmod(storePath(), 0o000);
  await assert.rejects(() => setSecret("GITHUB_TOKEN", "new"), /could not be read/);
  await chmod(storePath(), 0o600);
  assert.match(await readFile(storePath(), "utf8"), /OTHER: 'keep'/);
});

test("migration preserves a legacy value when a newer managed value differs", async () => {
  const dir = await home();
  setEnv(dir);
  const legacy = await writeLegacy(dir, {
    github: { token: "old-token", refreshToken: "" },
  });
  await writeStore(dir, "refs:\n  GITHUB_TOKEN: 'new-token'\n");
  const result = await migrateLegacyCredentials();
  assert.equal(result.removedLegacy, false);
  assert.equal(await exists(legacy), true);
  assert.match(await readFile(storePath(), "utf8"), /GITHUB_TOKEN: 'new-token'/);
});

test("migration preserves a legacy value when a different ambient value wins", async () => {
  const dir = await home();
  setEnv(dir, { GITHUB_TOKEN: "ambient-token" });
  const legacy = await writeLegacy(dir, {
    github: { token: "old-token", refreshToken: "" },
  });
  const result = await migrateLegacyCredentials();
  assert.equal(result.removedLegacy, false);
  assert.equal(await exists(legacy), true);
  assert.equal((await describeCredential("GITHUB_TOKEN")).source, "env");
  delete process.env.GITHUB_TOKEN;
});

test("migration moves an unmatched legacy value and removes the old file", async () => {
  const dir = await home();
  setEnv(dir);
  const legacy = await writeLegacy(dir, {
    github: { token: "only-copy", refreshToken: "refresh-copy" },
  });
  const result = await migrateLegacyCredentials();
  assert.equal(result.removedLegacy, true);
  assert.equal(await exists(legacy), false);
  assert.equal((await describeCredential("GITHUB_TOKEN")).resolved, true);
  assert.equal((await describeCredential("GITHUB_REFRESH_TOKEN")).resolved, true);
});

test("migration fails closed when the managed document is unreadable", async () => {
  const dir = await home();
  setEnv(dir);
  const legacy = await writeLegacy(dir, {
    github: { token: "only-copy", refreshToken: "" },
  });
  await writeStore(dir, "refs:\n  OTHER: 'keep'\n");
  await chmod(storePath(), 0o000);
  const result = await migrateLegacyCredentials();
  assert.equal(result.removedLegacy, false);
  assert.equal(await exists(legacy), true);
  await chmod(storePath(), 0o600);
});

test("env parsing handles export, quotes and comments", () => {
  const values = parseEnvDocument([
    "export GITHUB_TOKEN=plain # comment",
    'GITEA_TOKEN="quoted value"',
    "EMPTY=",
  ].join("\n"));
  assert.equal(values.get("GITHUB_TOKEN"), "plain");
  assert.equal(values.get("GITEA_TOKEN"), "quoted value");
  assert.equal(values.has("EMPTY"), false);
});

test("settings defaults are complete and the v1 migration preserves public values", async () => {
  const { connectorSettings } = await import("../shared/settings.ts");
  const defaults = connectorSettings.schema.parse({});
  assert.equal(defaults.github.credentialRef, "GITHUB_TOKEN");
  assert.equal(defaults.cloudflare.refreshCredentialRef, "CLOUDFLARE_REFRESH_TOKEN");
  assert.equal(defaults.gitea.defaultAlias, "default");

  const migrated = connectorSettings.schema.parse(connectorSettings.migrate({
    githubClientId: "Iv1.example",
    cloudflareClientId: "cf-client",
    cloudflareScopes: "page.read",
    giteaBaseUrl: "https://git.example.com/",
    giteaClientId: "gitea-client",
    giteaClientSecret: "legacy-secret",
    oauthCallbackOrigin: "https://paseo.example.com",
    oauthPort: 53682,
  }, 1));
  assert.equal(migrated.githubDeviceClientId, "Iv1.example");
  assert.equal(migrated.cloudflareOAuthClientId, "cf-client");
  assert.equal(migrated.cloudflareOAuthScopes, "page.read");
  assert.equal(migrated.gitea.apiBase, "https://git.example.com");
  assert.equal(migrated.giteaOAuthClientId, "gitea-client");
  assert.equal(migrated.giteaClientSecret, "legacy-secret");
  assert.equal(migrated.giteaCallbackOrigin, "https://paseo.example.com");
  assert.equal(migrated.oauthPort, 53682);
});
