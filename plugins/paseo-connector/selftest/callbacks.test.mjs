import assert from "node:assert/strict";
import test from "node:test";

const {
  callbackPath,
  callbackProviderFromPath,
  connectorCallbackUri,
  parseCallbackQuery,
} = await import("../shared/callbacks.ts");

test("recognizes the current and legacy callback paths with state", () => {
  assert.equal(callbackProviderFromPath("/api/connector/oauth/gitea/callback"), "gitea");
  assert.equal(callbackProviderFromPath("/api/connector/oauth/cloudflare/callback/"), "cloudflare");
  assert.equal(callbackProviderFromPath("/oauth/callback/gitea"), "gitea");
  assert.equal(callbackProviderFromPath("/oauth/callback/cloudflare/"), "cloudflare");
  assert.equal(callbackProviderFromPath("/oauth/callback/github"), null);
  assert.equal(callbackProviderFromPath("/api/connector/oauth/gitea"), null);

  const query = parseCallbackQuery("?code=abc%20123&state=xyz&error=access_denied&error_description=No");
  assert.deepEqual(query, {
    code: "abc 123",
    state: "xyz",
    error: "access_denied",
    errorDescription: "No",
  });
  const pasted = parseCallbackQuery("https://paseo.example.com/oauth/callback/gitea?code=c&state=s");
  assert.equal(pasted.code, "c");
  assert.equal(pasted.state, "s");
});

test("the URI builder keeps preview, authorize and exchange on one path", () => {
  assert.equal(callbackPath("gitea", "legacy"), "/oauth/callback/gitea");
  assert.equal(callbackPath("gitea", "dsh"), "/api/connector/oauth/gitea/callback");
  assert.equal(
    connectorCallbackUri("https://paseo.example.com/", "cloudflare", "legacy"),
    "https://paseo.example.com/oauth/callback/cloudflare",
  );
});

