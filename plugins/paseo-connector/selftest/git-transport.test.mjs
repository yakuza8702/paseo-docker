import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const { clone, pull } = await import("../.selftest-build/operations.cjs");

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Connector Test",
  GIT_AUTHOR_EMAIL: "connector@example.invalid",
  GIT_COMMITTER_NAME: "Connector Test",
  GIT_COMMITTER_EMAIL: "connector@example.invalid",
};

async function git(cwd, ...args) {
  return execFileAsync("git", args, { cwd, env: GIT_ENV });
}

async function makeBareRepo(root, relative, content = "one\n") {
  const bare = path.join(root, relative);
  await mkdir(bare, { recursive: true });
  await git(root, "init", "--bare", "-b", "main", bare);
  const seed = path.join(root, `.seed-${relative.replaceAll("/", "-")}`);
  await mkdir(seed, { recursive: true });
  await git(seed, "init", "-b", "main");
  await writeFile(path.join(seed, "README.md"), content);
  await git(seed, "add", "README.md");
  await git(seed, "commit", "-m", "one");
  await git(seed, "remote", "add", "origin", bare);
  await git(seed, "push", "origin", "main");
  return { bare, seed };
}

async function commitSeed(seed, content, message) {
  await writeFile(path.join(seed, "README.md"), content);
  await git(seed, "add", "README.md");
  await git(seed, "commit", "-m", message);
  await git(seed, "push", "origin", "main");
}

function basic(header, token, username) {
  if (!header?.startsWith("Basic ")) return false;
  try {
    const pair = Buffer.from(header.slice(6), "base64").toString("utf8");
    const split = pair.indexOf(":");
    return split > 0 && pair.slice(0, split) === username && pair.slice(split + 1) === token;
  } catch {
    return false;
  }
}

async function startGitServer(root, token, username = "connector-test") {
  let requests = 0;
  const server = http.createServer((req, response) => {
    requests += 1;
    if (!basic(req.headers.authorization, token, username)) {
      response.writeHead(401, {
        "content-type": "text/plain",
        "www-authenticate": 'Basic realm="connector-test"',
      });
      response.end("auth required");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const child = spawn("git", ["http-backend"], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.replace(/^\?/u, ""),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: req.headers["content-length"] ?? "",
        REMOTE_USER: "connector-test",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", () => {});
    child.on("close", () => {
      const body = Buffer.concat(chunks);
      const split = body.indexOf("\r\n\r\n");
      if (split === -1) {
        response.writeHead(500).end("bad CGI response");
        return;
      }
      const headers = body.subarray(0, split).toString("utf8").split("\r\n");
      const status = Number(/^Status:\s+(\d+)/iu.exec(headers[0])?.[1] ?? 200);
      const output = body.subarray(split + 4);
      const contentType = headers.find((line) => /^Content-Type:/iu.test(line));
      response.writeHead(status, contentType === undefined ? {} : { "content-type": contentType.split(":").slice(1).join(":").trim() });
      response.end(output);
    });
    req.pipe(child.stdin);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  return { origin, requests: () => requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

function valuesFor(provider, origin) {
  const section = (ref, refresh) => ({
    defaultAlias: "default",
    credentialRef: ref,
    aliases: {},
    refreshCredentialRef: refresh,
    refreshAliases: {},
  });
  return {
    outputLimit: 12000,
    requestTimeoutMs: 5000,
    github: { ...section("CONNECTOR_TEST_GH", "CONNECTOR_TEST_GH_REFRESH"), apiBase: origin, clientSecretRef: "CONNECTOR_TEST_GH_CLIENT_SECRET" },
    gitea: {
      ...section("CONNECTOR_TEST_GITEA", "CONNECTOR_TEST_GITEA_REFRESH"),
      apiBase: provider === "gitea" ? `${origin}/gitea` : "",
      allowSelfSigned: false,
    },
    cloudflare: { ...section("CONNECTOR_TEST_CF", "CONNECTOR_TEST_CF_REFRESH"), apiBase: "", oauthBase: "" },
    githubDeviceClientId: "client-id",
    githubClientId: "",
    giteaOAuthClientId: "",
    giteaClientId: "",
    giteaScopes: "",
    githubRequestedScopes: "repo workflow",
    cloudflareOAuthScopes: "",
    oauthPort: 53682,
  };
}

function installFetch(handler) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = previous;
  };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

async function fixture(provider, options = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), `connector-git-${provider}-`));
  const home = path.join(workspace, ".paseo-home");
  await mkdir(home, { recursive: true });
  process.env.PASEO_HOME = home;
  process.env.DSH_HOME = path.join(workspace, ".dsh-home");
  const relative = provider === "gitea" ? "gitea/owner/repo.git" : "owner/repo.git";
  const repo = await makeBareRepo(workspace, relative);
  const server = await startGitServer(workspace, options.token ?? "test-token");
  const values = valuesFor(provider, server.origin);
  const tokenRef = provider === "gitea" ? "CONNECTOR_TEST_GITEA" : "CONNECTOR_TEST_GH";
  process.env[tokenRef] = options.token ?? "test-token";
  const project = path.join(workspace, "work");
  await mkdir(project);
  const restoreFetch = installFetch(async (input) => {
    const url = String(input);
    if (url.includes("/user")) return json({ login: "connector-test" });
    return json({ unexpected: url }, 500);
  });
  return {
    workspace,
    project,
    repo,
    server,
    values,
    tokenRef,
    async cleanup() {
      restoreFetch();
      await server.close();
      await rm(workspace, { recursive: true, force: true });
    },
  };
}

test("GitHub clone and fast-forward pull use real authenticated Git HTTP", async (t) => {
  const fx = await fixture("github");
  t.after(() => fx.cleanup());
  const result = await clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace);
  assert.equal(result.ok, true);
  const checkout = path.join(fx.project, "repo");
  assert.equal(await readFile(path.join(checkout, "README.md"), "utf8"), "one\n");

  const config = await git(checkout, "config", "--list");
  assert.doesNotMatch(config.stdout, /test-token/);
  assert.doesNotMatch(config.stdout, /test-token/);
  const remote = await git(checkout, "config", "--get", "remote.origin.url");
  assert.doesNotMatch(remote.stdout, /test-token/);
  assert.match(remote.stdout, /\/owner\/repo\.git/);

  await commitSeed(fx.repo.seed, "two\n", "two");
  const pulled = await pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace);
  assert.equal(pulled.moved, true);
  const leftovers = await git(checkout, "for-each-ref", "--format=%(refname)", "refs/paseo-connector/pull");
  assert.equal(leftovers.stdout.trim(), "");
  assert.equal(await readFile(path.join(checkout, "README.md"), "utf8"), "two\n");

  // Diverge: a fast-forward must be refused and the worktree left alone.
  await git(checkout, "commit", "--allow-empty", "-m", "local");
  await commitSeed(fx.repo.seed, "three\n", "three");
  const localHeadBefore = (await git(checkout, "rev-parse", "HEAD")).stdout.trim();
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /fast-forward pull refused/,
  );
  assert.equal((await git(checkout, "rev-parse", "HEAD")).stdout.trim(), localHeadBefore);
  assert.equal(await readFile(path.join(checkout, "README.md"), "utf8"), "two\n");
});

test("Gitea subpath clone/pull authenticates through a non-default alias", async (t) => {
  const fx = await fixture("gitea", { token: "gitea-dev-token" });
  t.after(() => fx.cleanup());
  process.env.CONNECTOR_TEST_GITEA = "wrong-token";
  process.env.CONNECTOR_TEST_GITEA_DEV = "gitea-dev-token";
  fx.values.gitea.aliases = { dev: "CONNECTOR_TEST_GITEA_DEV" };
  const result = await clone(fx.values, { provider: "gitea", alias: "dev", owner: "owner", repo: "repo", path: "work/gitea-repo" }, fx.workspace);
  assert.equal(result.ok, true);
  const checkout = path.join(fx.project, "gitea-repo");
  const remote = await git(checkout, "config", "--get", "remote.origin.url");
  assert.match(remote.stdout, /\/gitea\/owner\/repo\.git/);
  await commitSeed(fx.repo.seed, "gitea-two\n", "gitea two");
  const pulled = await pull(fx.values, { provider: "gitea", alias: "dev", owner: "owner", repo: "repo", path: "work/gitea-repo" }, fx.workspace);
  assert.equal(pulled.moved, true);
  assert.equal(await readFile(path.join(checkout, "README.md"), "utf8"), "gitea-two\n");
});

test("local URL rewrites, credential helpers and hooks cannot run during pull", async (t) => {
  const fx = await fixture("github");
  t.after(() => fx.cleanup());
  const checkout = path.join(fx.project, "repo");
  await clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace);
  await commitSeed(fx.repo.seed, "two\n", "two");

  await git(checkout, "config", "url.http://evil.invalid/.insteadOf", `${fx.server.origin}/`);
  const before = fx.server.requests();
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /URL rewrite|effective Git config/,
  );
  assert.equal(fx.server.requests(), before);
  await git(checkout, "config", "--unset", "url.http://evil.invalid/.insteadOf");

  await git(checkout, "config", "credential.helper", "store");
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /credential helper|effective Git config/,
  );
  await git(checkout, "config", "--unset", "credential.helper");

  const included = path.join(fx.workspace, "included-config");
  await writeFile(included, `[url "http://evil.invalid/"]\n\tinsteadOf = ${fx.server.origin}/\n`);
  await git(checkout, "config", "include.path", included);
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /URL rewrite|effective Git config/,
  );
  await git(checkout, "config", "--unset", "include.path");

  await git(checkout, "config", "http.proxy", "http://127.0.0.1:9");
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /TLS override|effective Git config|redirect override/,
  );
  await git(checkout, "config", "--unset", "http.proxy");

  await git(checkout, "config", `http.${fx.server.origin}.sslCAInfo`, included);
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /TLS override|effective Git config/,
  );
  await git(checkout, "config", "--unset", `http.${fx.server.origin}.sslCAInfo`);

  const marker = path.join(fx.workspace, "hook-ran");
  const hook = path.join(checkout, ".git", "hooks", "post-merge");
  await writeFile(hook, `#!/bin/sh\nprintf yes > ${JSON.stringify(marker)}\n`, { mode: 0o700 });
  await pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace);
  await assert.rejects(() => stat(marker), /ENOENT/);
});

test("origin mismatch and workspace/symlink escapes are refused before auth", async (t) => {
  const fx = await fixture("github");
  t.after(() => fx.cleanup());
  const checkout = path.join(fx.project, "repo");
  await clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace);
  await git(checkout, "remote", "set-url", "origin", `${fx.server.origin}/other/repo.git`);
  const before = fx.server.requests();
  await assert.rejects(
    () => pull(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/repo" }, fx.workspace),
    /remote\.origin does not match/,
  );
  assert.equal(fx.server.requests(), before);

  const outside = await mkdtemp(path.join(tmpdir(), "connector-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(fx.workspace, "escape"));
  await rm(path.join(fx.workspace, "escape"), { recursive: true });
  await import("node:fs/promises").then(({ symlink }) => symlink(outside, path.join(fx.workspace, "escape")));
  await assert.rejects(
    () => clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "escape/child" }, fx.workspace),
    /inside this agent's working directory/,
  );
  await assert.rejects(() => stat(path.join(outside, "child")), /ENOENT/);

  await mkdir(path.join(fx.project, "existing"));
  await assert.rejects(
    () => clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/existing" }, fx.workspace),
    /already exists/,
  );
  assert.equal((await stat(path.join(fx.project, "existing"))).isDirectory(), true);
});

test("a refreshed token is used explicitly by the Git clone", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "connector-git-refresh-"));
  const home = path.join(workspace, ".paseo-home");
  await mkdir(home, { recursive: true });
  process.env.PASEO_HOME = home;
  process.env.DSH_HOME = path.join(workspace, ".dsh-home");
  const repo = await makeBareRepo(workspace, "owner/repo.git");
  const project = path.join(workspace, "work");
  await mkdir(project);
  const server = await startGitServer(workspace, "new-token");
  process.env.CONNECTOR_TEST_GH = "old-token";
  process.env.CONNECTOR_TEST_GH_REFRESH = "old-refresh";
  const values = valuesFor("github", server.origin);
  let sawOld = false;
  const restoreFetch = installFetch(async (input, init) => {
    const url = String(input);
    if (url.includes("/user")) {
      const auth = String(init?.headers?.Authorization ?? init?.headers?.authorization ?? "");
      if (auth.includes("old-token")) {
        sawOld = true;
        return json({ message: "expired" }, 401);
      }
      return json({ login: "connector-test" });
    }
    if (url.includes("login/oauth/access_token")) {
      return json({ access_token: "new-token", refresh_token: "new-refresh" });
    }
    return json({ unexpected: url }, 500);
  });
  t.after(async () => {
    restoreFetch();
    await server.close();
    await rm(workspace, { recursive: true, force: true });
  });
  const result = await clone(values, { provider: "github", owner: "owner", repo: "repo", path: "work/refreshed" }, workspace);
  assert.equal(result.ok, true);
  assert.equal(sawOld, true);
  assert.equal(await readFile(path.join(workspace, "work", "refreshed", "README.md"), "utf8"), "one\n");
  const stored = await readFile(path.join(home, ".credential.yaml"), "utf8");
  assert.match(stored, /CONNECTOR_TEST_GH: 'new-token'/);
  assert.doesNotMatch(stored, /old-token/);
  assert.equal(repo.bare.endsWith("repo.git"), true);
});


test("a failed clone releases only its still-empty reserved directory", async (t) => {
  const fx = await fixture("github");
  t.after(() => fx.cleanup());
  process.env.CONNECTOR_TEST_GH = "wrong-token";
  await assert.rejects(
    () => clone(fx.values, { provider: "github", owner: "owner", repo: "repo", path: "work/failed" }, fx.workspace),
    /git clone failed/,
  );
  await assert.rejects(() => stat(path.join(fx.project, "failed")), /ENOENT/);
});
