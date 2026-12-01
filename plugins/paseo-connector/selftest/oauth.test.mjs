import assert from "node:assert/strict";
import test from "node:test";

const { beginRedirect, callbackStyleOf, callbackUrlFor, completeRedirect, redirectUriForAttempt } = await import("../.selftest-build/oauth.cjs");

const values = {
  oauthPort: 53682,
  gitea: {
    defaultAlias: "default",
    credentialRef: "GITEA_TOKEN",
    aliases: {},
    refreshCredentialRef: "GITEA_REFRESH_TOKEN",
    refreshAliases: {},
    apiBase: "https://gitea.example.com",
    allowSelfSigned: false,
  },
  giteaClientSecretRef: "GITEA_CLIENT_SECRET",
  giteaOAuthClientId: "client",
  giteaClientId: "client",
  giteaScopes: "",
  giteaCallbackOrigin: "",
  giteaCallbackStyle: "",
  cloudflare: { apiBase: "", oauthBase: "" },
  cloudflareCallbackOrigin: "",
  cloudflareCallbackStyle: "",
};

test("callback style is auto on a listener install and legacy on an explicit page origin", () => {
  assert.equal(callbackStyleOf(values, "gitea"), "dsh");
  assert.equal(callbackUrlFor(values, "gitea"), "http://127.0.0.1:53682/api/connector/oauth/gitea/callback");

  const page = { ...values, giteaCallbackOrigin: "https://paseo.example.com" };
  assert.equal(callbackStyleOf(page, "gitea"), "legacy");
  assert.equal(callbackUrlFor(page, "gitea"), "https://paseo.example.com/oauth/callback/gitea");

  const explicit = { ...page, giteaCallbackStyle: "dsh" };
  assert.equal(callbackStyleOf(explicit, "gitea"), "dsh");
  assert.equal(callbackUrlFor(explicit, "gitea"), "https://paseo.example.com/api/connector/oauth/gitea/callback");
});

test("a redirect completion requires a state", async () => {
  beginRedirect(values, "gitea", "https://paseo.example.com/oauth/callback/gitea");
  const missing = await completeRedirect(values, "gitea", "code", "");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /state is missing/);
  const wrong = await completeRedirect(values, "gitea", "code", "not-a-state");
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /Unknown or expired/);
});

test("the listener correlates state and does not end an unrelated poll", async () => {
  const net = await import("node:net");
  const { ensureCallbackServer, resultOf, stopCallbackServer } = await import("../.selftest-build/oauth.cjs");
  const port = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address !== null ? address.port : 54382));
    });
  });
  await ensureCallbackServer(port, async () => values);
  try {
    const base = `http://127.0.0.1:${port}`;
    const manual = await fetch(`${base}/api/connector/oauth/gitea/callback`);
    assert.equal(manual.status, 200);
    assert.match(await manual.text(), /carried no code/);
    assert.equal(resultOf("gitea"), null, "a manual visit must not create a result");

    const legacy = await fetch(`${base}/oauth/callback/cloudflare`);
    assert.equal(legacy.status, 200);
    assert.match(await legacy.text(), /carried no code/);
    assert.equal(resultOf("cloudflare"), null);

    const start = beginRedirect(values, "gitea", `${base}/oauth/callback/gitea`);
    const state = new URL(start.authorizeUrl).searchParams.get("state");
    assert.ok(state);
    const wrongProvider = await fetch(`${base}/api/connector/oauth/cloudflare/callback?error=denied&state=${encodeURIComponent(state)}`);
    assert.equal(wrongProvider.status, 200);
    assert.equal(resultOf("gitea"), null, "a wrong-provider callback must not consume the attempt");
    assert.equal(resultOf("cloudflare"), null, "a wrong-provider callback must not mark the other provider");

    const refused = await fetch(`${base}/api/connector/oauth/gitea/callback?error=access_denied&state=${encodeURIComponent(state)}`);
    assert.equal(refused.status, 200);
    assert.equal(resultOf("gitea")?.status, "error");
  } finally {
    await stopCallbackServer();
  }
});

test("a browser-supplied origin and style define one attempt's exact redirect URI", () => {
  assert.equal(
    redirectUriForAttempt(values, "gitea", "https://paseo.example.com", "legacy"),
    "https://paseo.example.com/oauth/callback/gitea",
  );
  assert.equal(
    redirectUriForAttempt(values, "gitea", "https://paseo.example.com", "dsh"),
    "https://paseo.example.com/api/connector/oauth/gitea/callback",
  );
  assert.throws(() => redirectUriForAttempt(values, "gitea", "https://paseo.example.com/path", "legacy"));
});
