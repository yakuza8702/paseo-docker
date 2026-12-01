import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const startLoginCalls = [];
const externalCalls = [];
const settingsSaveCalls = [];
const secretSaveCalls = [];

const provider = (id, aliases, overrides = {}) => ({
  id,
  label: id === "github" ? "GitHub" : id === "gitea" ? "Gitea" : "Cloudflare",
  connected: aliases.some((row) => row.resolved),
  login: null,
  detail: null,
  credentialRef: aliases[0]?.credentialRef ?? "",
  autoRenew: true,
  storedAt: "file",
  source: "file",
  defaultAlias: aliases[0]?.alias ?? "default",
  aliases,
  baseUrl: id === "gitea" ? "https://gitea.example.com" : null,
  ...overrides,
});

const alias = (name, resolved, extra = {}) => ({
  alias: name,
  credentialRef: `GITEA_${name.toUpperCase()}`,
  resolved,
  source: resolved ? "file" : null,
  refreshCredentialRef: `GITEA_${name.toUpperCase()}_REFRESH`,
  refreshResolved: true,
  liveness: null,
  ...extra,
});

function makeReport() {
  return {
    providers: [
      provider("github", [alias("default", true)]),
      provider("cloudflare", [alias("default", true)]),
      provider("gitea", [alias("default", true), alias("alt", false)], {
        credentialRef: "GITEA_DEFAULT",
      }),
    ],
    tools: [],
    callbackBase: "http://127.0.0.1:53682",
    storePath: "/home/paseo/.paseo/.credential.yaml",
    settings: {
      giteaBaseUrl: "https://gitea.example.com",
      githubClientId: "",
      giteaClientId: "client-1",
      cloudflareClientId: "",
      githubClientIdConfigured: false,
      giteaClientIdConfigured: true,
      cloudflareClientIdConfigured: false,
      giteaClientSecretConfigured: true,
      legacyGiteaClientSecretMatchesRef: false,
      giteaCallbackOrigin: "",
      cloudflareCallbackOrigin: "",
      giteaCallbackStyle: "dsh",
      cloudflareCallbackStyle: "",
      callback: {
        gitea: {
          origin: "http://127.0.0.1:53682",
          uri: "http://127.0.0.1:53682/api/connector/oauth/gitea/callback",
          style: "dsh",
          configured: false,
        },
        cloudflare: {
          origin: "http://127.0.0.1:53682",
          uri: "http://127.0.0.1:53682/oauth/callback/cloudflare",
          style: "legacy",
          configured: false,
        },
      },
    },
    pendingLogin: null,
  };
}

let reportState = makeReport();
let settingsState = {
  github: { defaultAlias: "default", credentialRef: "GITHUB_TOKEN", aliases: {}, refreshCredentialRef: "GITHUB_REFRESH_TOKEN", refreshAliases: {}, apiBase: "", clientSecretRef: "GITHUB_CLIENT_SECRET" },
  cloudflare: { defaultAlias: "default", credentialRef: "CLOUDFLARE_API_TOKEN", aliases: {}, refreshCredentialRef: "CLOUDFLARE_REFRESH_TOKEN", refreshAliases: {}, apiBase: "", oauthBase: "" },
  gitea: { defaultAlias: "default", credentialRef: "GITEA_TOKEN", aliases: { alt: "GITEA_ALT" }, refreshCredentialRef: "GITEA_REFRESH_TOKEN", refreshAliases: {}, apiBase: "https://gitea.example.com", allowSelfSigned: false },
  giteaClientSecret: "",
  oauthCallbackOrigin: "",
  oauthPort: 53682,
  githubClientId: "",
  giteaClientId: "client-1",
  giteaOAuthClientId: "client-1",
  cloudflareClientId: "",
  cloudflareOAuthClientId: "",
  githubDeviceClientId: "",
  giteaCallbackOrigin: "",
  cloudflareCallbackOrigin: "",
  giteaCallbackStyle: "dsh",
  cloudflareCallbackStyle: "",
  giteaClientSecretRef: "GITEA_CLIENT_SECRET",
  outputLimit: 8000,
  requestTimeoutMs: 20000,
  githubRequestedScopes: "repo workflow",
  githubScopes: "repo workflow",
  cloudflareOAuthScopes: "",
  cloudflareScopes: "",
  giteaScopes: "",
  githubApiBase: "https://api.github.com",
  cloudflareApiBase: "https://api.cloudflare.com",
  giteaBaseUrl: "https://gitea.example.com",
};

const clientModule = {
  useSettings: () => ({
    status: "ready",
    revision: "rev-1",
    values: settingsState,
    saving: false,
    saveError: null,
    save: async (values) => {
      settingsSaveCalls.push(values);
      settingsState = values;
      return true;
    },
    reset: async () => true,
    reload: async () => {},
  }),
  useRpc: (contract) => {
    if (contract.name === "connector.status") return async () => reportState;
    if (contract.name === "connector.login.start") {
      return async (input) => {
        startLoginCalls.push(input);
        return {
          mode: "redirect",
          authorizeUrl: "https://gitea.example.com/login/oauth/authorize?state=test",
          redirectUri: reportState.settings.callback.gitea.uri,
        };
      };
    }
    if (contract.name === "connector.login.poll") {
      return async () => ({ status: "pending", message: "Waiting", login: null });
    }
    if (contract.name === "connector.secret.set") {
      return async (input) => {
        secretSaveCalls.push(input);
        return { ok: true, credentialRef: "GITEA_CLIENT_SECRET" };
      };
    }
    return async () => ({ ok: true, message: "ok" });
  },
  openExternalUrl: async (url) => {
    externalCalls.push(url);
  },
};

const uiModule = { copyText: async () => {} };
const rootModule = { defineSettings: (definition) => definition, defineRpc: (definition) => definition };

const React = await import("react");
const host = (name) => (props) => React.createElement(name, props, props.children);
const reactNative = {
  View: host("View"),
  Text: host("Text"),
  Pressable: host("Pressable"),
  ScrollView: host("ScrollView"),
  TextInput: host("TextInput"),
  Platform: { select: (values) => values.default ?? values.ios },
};

const originalLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
  if (request === "react-native") return reactNative;
  if (request === "@getpaseo/plugin/client") return clientModule;
  if (request === "@getpaseo/plugin/client/ui") return uiModule;
  if (request === "@getpaseo/plugin") return rootModule;
  return originalLoad.call(this, request, parent, isMain);
};

const TestRenderer = await import("react-test-renderer");
const { act } = TestRenderer;
const { ConnectorScreen } = await import("../.selftest-build/ConnectorScreen.cjs");

const theme = {
  colors: {
    surface0: "#111",
    surface1: "#181818",
    surface2: "#222",
    border: "#333",
    foreground: "#eee",
    foregroundMuted: "#999",
    accent: "#36f",
    accentForeground: "#fff",
    statusSuccess: "#3c3",
    statusWarning: "#fb3",
    statusDanger: "#f33",
  },
};

function pressables(root) {
  return root.findAll((node) => node.type === "Pressable");
}

function textOf(root) {
  return root.findAll((node) => node.type === "Text").map((node) => String(node.props.children ?? "")).join(" ");
}

async function render(t) {
  startLoginCalls.length = 0;
  externalCalls.length = 0;
  settingsSaveCalls.length = 0;
  secretSaveCalls.length = 0;
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(ConnectorScreen, { theme, layout: { compact: false, platform: "web" } }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  t.after(async () => {
    await act(async () => {
      renderer?.unmount();
    });
  });
  return renderer.root;
}

async function openAltLogin(root) {
  const rowLogin = pressables(root).filter((node) => node.props.accessibilityLabel === "Login");
  assert.equal(rowLogin.length, 1);
  await act(async () => {
    rowLogin[0].props.onPress();
  });
}

test("Login opens setup first and panel Login starts OAuth with the clicked alias", async (t) => {
  reportState = makeReport();
  settingsState = { ...settingsState, giteaClientId: "client-1", giteaOAuthClientId: "client-1" };
  const root = await render(t);
  await openAltLogin(root);

  assert.deepEqual(startLoginCalls, [], "row Login must only open setup");
  const visible = textOf(root);
  assert.match(visible, /Client ID: client-1/);
  assert.match(visible, /Saved — a client secret is stored\./);
  assert.match(visible, /http:\/\/127\.0\.0\.1:53682\/api\/connector\/oauth\/gitea\/callback/);
  assert.match(visible, /Callback URI to register on the OAuth2 application/);
  assert.doesNotMatch(visible, /DSH/);
  assert.match(textOf(root), /\/home\/paseo\/\.paseo\/\.credential\.yaml/);

  const panelLogin = pressables(root).filter((node) => node.props.accessibilityLabel === "Login");
  assert.equal(panelLogin.length, 1);
  await act(async () => {
    panelLogin[0].props.onPress();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(startLoginCalls.length, 1);
  assert.equal(startLoginCalls[0].provider, "gitea");
  assert.equal(startLoginCalls[0].alias, "alt");
  assert.equal(startLoginCalls[0].redirectOrigin, "http://127.0.0.1:53682");
  assert.equal(startLoginCalls[0].callbackStyle, "dsh");
  assert.ok(externalCalls[0]?.includes("gitea.example.com"));
});

test("blank Client ID shows a Save field and does not enable authorization", async (t) => {
  reportState = makeReport();
  reportState.settings.giteaClientId = "";
  reportState.settings.giteaClientIdConfigured = false;
  settingsState = { ...settingsState, giteaClientId: "", giteaOAuthClientId: "", giteaCallbackStyle: "dsh" };
  const root = await render(t);
  await openAltLogin(root);

  const input = root.find((node) => node.type === "TextInput" && node.props.accessibilityLabel === "OAuth client ID");
  await act(async () => {
    input.props.onChangeText("new-client");
  });
  const save = pressables(root).find((node) => node.props.accessibilityLabel === "Save");
  assert.ok(save);
  await act(async () => {
    save.props.onPress();
  });
  assert.equal(settingsSaveCalls.at(-1)?.giteaClientId, "new-client");
  const login = pressables(root).find((node) => node.props.accessibilityLabel === "Login");
  assert.equal(login?.props.accessibilityState?.disabled, true);
});

test("missing secret shows a write-only field and Save secret sends it once", async (t) => {
  reportState = makeReport();
  reportState.settings.giteaClientSecretConfigured = false;
  settingsState = { ...settingsState, giteaClientId: "client-1", giteaOAuthClientId: "client-1" };
  const root = await render(t);
  await openAltLogin(root);

  const visible = textOf(root);
  assert.match(visible, /Save the application client secret first\./);
  const input = root.find((node) => node.type === "TextInput" && node.props.accessibilityLabel === "Gitea client secret");
  await act(async () => {
    input.props.onChangeText("s3cr3t-value");
  });
  const save = pressables(root).find((node) => node.props.accessibilityLabel === "Save secret");
  assert.ok(save);
  await act(async () => {
    save.props.onPress();
  });
  assert.deepEqual(secretSaveCalls, [{ provider: "gitea", secret: "s3cr3t-value" }]);
  assert.doesNotMatch(textOf(root), /s3cr3t-value/);
});

test("Replace reopens a masked secret field without exposing the saved value", async (t) => {
  reportState = makeReport();
  settingsState = { ...settingsState, giteaClientId: "client-1", giteaOAuthClientId: "client-1" };
  const root = await render(t);
  await openAltLogin(root);
  const replace = pressables(root).find((node) => node.props.accessibilityLabel === "Replace");
  assert.ok(replace);
  await act(async () => {
    replace.props.onPress();
  });
  const input = root.find((node) => node.type === "TextInput" && node.props.accessibilityLabel === "Gitea client secret");
  assert.equal(input.props.secureTextEntry, true);
  assert.equal(input.props.value, "");
});

test("a public browser tab derives a reachable legacy callback without an override", async (t) => {
  globalThis.window = { location: { origin: "https://paseo.example.com" } };
  t.after(() => {
    delete globalThis.window;
  });
  reportState = makeReport();
  reportState.settings.giteaCallbackStyle = "";
  reportState.settings.callback.gitea = {
    origin: "http://127.0.0.1:53682",
    uri: "http://127.0.0.1:53682/api/connector/oauth/gitea/callback",
    style: "dsh",
    configured: false,
  };
  settingsState = { ...settingsState, giteaClientId: "client-1", giteaOAuthClientId: "client-1", giteaCallbackStyle: "" };
  const root = await render(t);
  await openAltLogin(root);

  assert.match(textOf(root), /https:\/\/paseo\.example\.com\/oauth\/callback\/gitea/);
  assert.match(textOf(root), /\(derived from this tab\)/);
  const panelLogin = pressables(root).filter((node) => node.props.accessibilityLabel === "Login");
  await act(async () => {
    panelLogin[0].props.onPress();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(startLoginCalls[0].redirectOrigin, "https://paseo.example.com");
  assert.equal(startLoginCalls[0].callbackStyle, "legacy");
});

test("a saved callback origin overrides the tab origin and selected path is authoritative", async (t) => {
  globalThis.window = { location: { origin: "https://other.example.com" } };
  t.after(() => {
    delete globalThis.window;
  });
  reportState = makeReport();
  reportState.settings.giteaCallbackOrigin = "https://paseo.example.com";
  reportState.settings.giteaCallbackStyle = "dsh";
  reportState.settings.callback.gitea = {
    origin: "https://paseo.example.com",
    uri: "https://paseo.example.com/api/connector/oauth/gitea/callback",
    style: "dsh",
    configured: true,
  };
  settingsState = {
    ...settingsState,
    giteaClientId: "client-1",
    giteaOAuthClientId: "client-1",
    giteaCallbackOrigin: "https://paseo.example.com",
    giteaCallbackStyle: "dsh",
  };
  const root = await render(t);
  await openAltLogin(root);

  assert.match(textOf(root), /https:\/\/paseo\.example\.com\/api\/connector\/oauth\/gitea\/callback/);
  const useTab = pressables(root).find((node) => node.props.accessibilityLabel === "Use this tab");
  assert.ok(useTab, "a differing tab origin offers an explicit clear");
  await act(async () => {
    useTab.props.onPress();
  });
  assert.equal(settingsSaveCalls.at(-1)?.giteaCallbackOrigin, "");
  const panelLogin = pressables(root).filter((node) => node.props.accessibilityLabel === "Login");
  await act(async () => {
    panelLogin[0].props.onPress();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(startLoginCalls[0].redirectOrigin, "https://paseo.example.com");
  assert.equal(startLoginCalls[0].callbackStyle, "dsh");
});

test("a conflicting legacy settings secret is not cleared automatically", async (t) => {
  reportState = makeReport();
  reportState.settings.legacyGiteaClientSecretMatchesRef = false;
  settingsState = { ...settingsState, giteaClientSecret: "different-legacy-secret" };
  await render(t);
  assert.equal(settingsSaveCalls.length, 0);
});

test("an exactly matched legacy settings secret is cleared", async (t) => {
  reportState = makeReport();
  reportState.settings.legacyGiteaClientSecretMatchesRef = true;
  settingsState = { ...settingsState, giteaClientSecret: "matching-legacy-secret" };
  await render(t);
  assert.equal(settingsSaveCalls.length, 1);
  assert.equal(settingsSaveCalls[0].giteaClientSecret, "");
});
