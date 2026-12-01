import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc, useSettings } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import type { RpcOutput } from "@getpaseo/plugin";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import {
  connectorLoginCompleteRpc,
  connectorLoginPollRpc,
  connectorLoginStartRpc,
  connectorLogoutRpc,
  connectorSecretSetRpc,
  connectorStatusRpc,
  connectorTestRpc,
  type AliasState,
  type ProviderState,
} from "../shared/contracts";
import { connectorSettings, EMPTY_CONNECTOR_VALUES, type ConnectorValues } from "../shared/settings";
import { connectorCallbackUri, parseCallbackQuery, type CallbackStyle } from "../shared/callbacks";
import { browserOrigin } from "./web";

type ProviderId = "github" | "cloudflare" | "gitea";
type Report = RpcOutput<typeof connectorStatusRpc>;

const PROVIDER_ORDER: ProviderId[] = ["github", "cloudflare", "gitea"];

const PROVIDER_LABEL: Record<ProviderId, string> = {
  github: "GitHub",
  cloudflare: "Cloudflare",
  gitea: "Gitea",
};

const PROVIDER_INSTRUCTIONS: Record<ProviderId, string> = {
  github:
    "GitHub uses the OAuth device flow. A code appears here; approve it on github.com and the reference resolves by itself.",
  cloudflare:
    "Cloudflare uses a public PKCE OAuth client — there is no client secret. Register the callback URI below on the client, then authorize in the tab that opens.",
  gitea:
    "Gitea uses an OAuth2 authorization-code flow. Save the application Client ID and Client Secret here; the secret is written once through its credential reference.",
};

const PROVIDER_GUIDES: Record<ProviderId, string[]> = {
  github: [
    "Create a GitHub OAuth App and enable Device Flow.",
    "Save its public Client ID here — the device flow uses no client secret.",
    "Press Start device flow, then approve the code on github.com.",
  ],
  gitea: [
    "Set the Base URL to your instance origin.",
    "Create an OAuth2 application in your Gitea account settings.",
    "Register the Callback URI shown here exactly as written.",
    "Copy the application Client ID and Client Secret into this panel.",
    "Press Login and authorize the application in the new tab.",
  ],
  cloudflare: [
    "Create an OAuth client under Manage Account → OAuth clients.",
    "Use token authentication None (PKCE) — there is no client secret.",
    "Register the Callback URI shown here, then save the public Client ID.",
    "Press Login and authorize in the new tab.",
  ],
};

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatUserCode(code: string): string {
  const bare = String(code ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/gu, "");
  return bare.length === 8 ? `${bare.slice(0, 4)}-${bare.slice(4)}` : code;
}
const ALIAS_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/* -------------------------------------------------------------- primitives */

function Badge({
  text,
  tone,
  theme,
}: {
  text: string;
  tone: "muted" | "ok" | "bad" | "warn";
  theme: PluginScreenProps["theme"];
}) {
  const color =
    tone === "ok"
      ? theme.colors.statusSuccess
      : tone === "bad"
        ? theme.colors.statusDanger
        : tone === "warn"
          ? theme.colors.statusWarning
          : theme.colors.foregroundMuted;
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface2,
        borderRadius: 999,
        paddingHorizontal: 7,
        paddingVertical: 1,
        marginRight: 6,
      }}
    >
      <Text style={{ color, fontSize: 11 }}>{text}</Text>
    </View>
  );
}

function Button({
  label,
  onPress,
  tone = "plain",
  disabled,
  busy,
  theme,
}: {
  label: string;
  onPress: () => void;
  tone?: "plain" | "primary" | "danger";
  disabled?: boolean;
  busy?: boolean;
  theme: PluginScreenProps["theme"];
}) {
  const primary = tone === "primary";
  const color = primary
    ? theme.colors.surface0
    : tone === "danger"
      ? theme.colors.statusDanger
      : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled === true, busy: busy === true }}
      disabled={disabled === true}
      onPress={onPress}
      style={({ pressed }) => ({
        height: 28,
        paddingHorizontal: primary ? 12 : 10,
        borderRadius: 6,
        borderWidth: primary ? 0 : 1,
        borderColor: tone === "danger" ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor: primary ? theme.colors.foreground : "transparent",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled === true ? 0.45 : pressed ? 0.72 : 1,
      })}
    >
      <Text style={{ color, fontSize: 12, fontWeight: primary ? "600" : "500" }}>
        {busy === true ? "Working…" : label}
      </Text>
    </Pressable>
  );
}

function TextField({
  value,
  onChangeText,
  placeholder,
  theme,
  secureTextEntry,
  accessibilityLabel,
}: {
  value: string;
  onChangeText: (text: string) => void;
  placeholder: string;
  theme: PluginScreenProps["theme"];
  secureTextEntry?: boolean;
  accessibilityLabel: string;
}) {
  return (
    <TextInput
      accessibilityLabel={accessibilityLabel}
      autoCapitalize="none"
      autoCorrect={false}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      secureTextEntry={secureTextEntry}
      style={{
        flex: 1,
        minWidth: 0,
        height: 32,
        paddingHorizontal: 8,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        color: theme.colors.foreground,
        backgroundColor: "transparent",
        fontSize: 13,
        fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
      }}
      value={value}
    />
  );
}

function cardStyle(theme: PluginScreenProps["theme"]) {
  return {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 8,
  };
}

/* ------------------------------------------------------------------ screen */

export function ConnectorScreen({ theme, layout }: PluginScreenProps) {
  const settings = useSettings(connectorSettings);
  const readStatus = useRpc(connectorStatusRpc);
  const startLogin = useRpc(connectorLoginStartRpc);
  const pollLogin = useRpc(connectorLoginPollRpc);
  const completeLogin = useRpc(connectorLoginCompleteRpc);
  const logout = useRpc(connectorLogoutRpc);
  const testConnection = useRpc(connectorTestRpc);
  const saveClientSecret = useRpc(connectorSecretSetRpc);

  const [report, setReport] = useState<Report | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<ProviderId | null>(null);
  const [aliasDraft, setAliasDraft] = useState("default");
  const [refDraft, setRefDraft] = useState("");
  const [baseDraft, setBaseDraft] = useState("");
  const [baseTouched, setBaseTouched] = useState(false);
  const [loginOpen, setLoginOpen] = useState<ProviderId | null>(null);
  const [loginAlias, setLoginAlias] = useState<string | null>(null);
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [deviceUri, setDeviceUri] = useState("https://github.com/login/device");
  const [loginPending, setLoginPending] = useState<ProviderId | null>(null);
  const [loginRedirect, setLoginRedirect] = useState<string | null>(null);
  const [pasteCode, setPasteCode] = useState("");
  const [clientIdDraft, setClientIdDraft] = useState("");
  const [clientIdEditing, setClientIdEditing] = useState<ProviderId | null>(null);
  const [secretEditing, setSecretEditing] = useState(false);
  const [secretDraft, setSecretDraft] = useState("");
  const [secretRevealed, setSecretRevealed] = useState(false);
  const [originEditing, setOriginEditing] = useState<ProviderId | null>(null);
  const [originDraft, setOriginDraft] = useState("");
  const [guideOpen, setGuideOpen] = useState<ProviderId | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const restored = useRef(false);

  const mono = Platform.select({ ios: "Menlo", default: "monospace" });
  const contentPadding = layout.compact ? 16 : 24;
  const tabOrigin = browserOrigin();

  const note = (provider: ProviderId | "page", text: string) => {
    setNotes((current) => ({ ...current, [provider]: text }));
  };

  const refresh = async () => {
    try {
      const next = await readStatus({ probe: true });
      setReport(next);
      setLoadError(null);
      if (!baseTouched) setBaseDraft(next.providers.find((row) => row.id === "gitea")?.baseUrl ?? "");
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  /* Restore a device code the daemon is still watching after a page reload. */
  useEffect(() => {
    if (restored.current || report === null) return;
    const pending = report.pendingLogin;
    if (pending && pending.status === "pending" && pending.userCode) {
      restored.current = true;
      setLoginOpen("github");
      setLoginPending("github");
      setDeviceCode(pending.userCode);
      setDeviceUri(pending.verificationUri ?? "https://github.com/login/device");
      note("page", pending.message);
    }
  }, [report]);

  /* One-time cleanup of the first port's secret-in-settings mistake. The server
   * has already copied the value into its credential reference; only clear the
   * settings copy after the reference is known to resolve. */
  const clearedLegacy = useRef(false);
  useEffect(() => {
    if (clearedLegacy.current || settings.status !== "ready" || report === null) return;
    if (settings.values.giteaClientSecret !== "" && report.settings.legacyGiteaClientSecretMatchesRef) {
      clearedLegacy.current = true;
      void settings.save({ ...settings.values, giteaClientSecret: "" }, settings.revision);
    }
  }, [settings.status, settings.status === "ready" ? settings.revision : "", report?.settings.giteaClientSecretConfigured]);

  /* Poll the one in-flight login. The server owns the flow and writes the
   * credential; this page only renders the result. */
  useEffect(() => {
    if (loginPending === null) return;
    if (pollTimer.current) clearInterval(pollTimer.current);
    pollTimer.current = setInterval(() => {
      void (async () => {
        try {
          const answer = await pollLogin({ provider: loginPending });
          if (answer.status === "connected") {
            if (pollTimer.current) clearInterval(pollTimer.current);
            resetLoginPanel();
            note(loginPending, answer.message);
            await refresh();
          } else if (answer.status === "error" || answer.status === "idle") {
            if (pollTimer.current) clearInterval(pollTimer.current);
            setLoginPending(null);
            setDeviceCode(null);
            note(loginPending, answer.message);
          }
        } catch (error) {
          note(loginPending, error instanceof Error ? error.message : String(error));
        }
      })();
    }, 2500);
    return () => {
      if (pollTimer.current) clearInterval(pollTimer.current);
    };
  }, [loginPending]);

  const values: ConnectorValues = settings.status === "ready" ? settings.values : EMPTY_CONNECTOR_VALUES;
  const settingsReady = settings.status === "ready";
  const revision = settings.status === "ready" ? settings.revision : null;

  const saveSettings = async (next: ConnectorValues, provider: ProviderId | "page", success: string): Promise<boolean> => {
    if (!settingsReady || revision === null) {
      note(provider, "Settings are still loading.");
      return false;
    }
    const saved = await settings.save(next, revision);
    if (!saved) {
      note(provider, settings.saveError ?? "Save failed.");
      return false;
    }
    note(provider, success);
    await refresh();
    return true;
  };

  const startEdit = (provider: ProviderId, row?: AliasState) => {
    setEditing(provider);
    setAliasDraft(row?.alias ?? report?.providers.find((entry) => entry.id === provider)?.defaultAlias ?? "default");
    setRefDraft(row?.credentialRef ?? "");
    note(provider, "");
  };

  const saveReference = async (provider: ProviderId) => {
    const alias = aliasDraft.trim();
    const ref = refDraft.trim();
    if (!ALIAS_PATTERN.test(alias)) {
      note(provider, "Alias must be lowercase letters, digits or dashes, 1–32 characters.");
      return;
    }
    if (!REF_PATTERN.test(ref)) {
      note(provider, "Reference must be a name like GITHUB_TOKEN (letters, digits, underscore; not starting with a digit).");
      return;
    }
    const section = values[provider];
    const nextSection =
      alias === (section.defaultAlias?.trim() || "default")
        ? { ...section, credentialRef: ref }
        : { ...section, aliases: { ...section.aliases, [alias]: ref } };
    setBusy(`ref:${provider}`);
    const saved = await saveSettings(
      { ...values, [provider]: nextSection },
      provider,
      `${ref} saved.`,
    );
    setBusy(null);
    if (saved) setEditing(null);
  };

  const saveBaseUrl = async () => {
    let base = "";
    const draft = baseDraft.trim().replace(/\/+$/u, "");
    if (draft !== "") {
      const match = /^(https?):\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?(?:\/api\/v1)?\/?$/u.exec(draft);
      if (match === null) {
        note("gitea", "Base URL must be an absolute http(s) origin, e.g. https://git.example.com.");
        return;
      }
      base = `${match[1]}://${match[2]}${match[3] === undefined ? "" : `:${match[3]}`}`;
    }
    setBusy("url");
    await saveSettings(
      { ...values, gitea: { ...values.gitea, apiBase: base }, giteaBaseUrl: base },
      "gitea",
      "Base URL saved.",
    );
    setBaseDraft(base);
    setBaseTouched(false);
    setBusy(null);
  };

  const saveClientId = async (provider: ProviderId) => {
    const value = clientIdDraft.trim();
    if (value !== "" && !/^[A-Za-z0-9._-]{1,255}$/u.test(value)) {
      note(provider, "Client ids use letters, digits, dot, underscore or dash.");
      return;
    }
    const next = { ...values };
    if (provider === "github") {
      next.githubDeviceClientId = value;
      next.githubClientId = value;
    } else if (provider === "gitea") {
      next.giteaOAuthClientId = value;
      next.giteaClientId = value;
    } else {
      next.cloudflareOAuthClientId = value;
      next.cloudflareClientId = value;
    }
    setBusy(`clientid:${provider}`);
    const saved = await saveSettings(next, provider, "Client ID saved.");
    setBusy(null);
    if (saved) {
      setClientIdEditing(null);
      setClientIdDraft("");
    }
  };

  const resetLoginPanel = () => {
    setLoginOpen(null);
    setLoginAlias(null);
    setLoginPending(null);
    setDeviceCode(null);
    setLoginRedirect(null);
    setPasteCode("");
    setClientIdEditing(null);
    setClientIdDraft("");
    setSecretEditing(false);
    setSecretDraft("");
    setSecretRevealed(false);
    setOriginEditing(null);
    setOriginDraft("");
    setGuideOpen(null);
  };

  const openLoginPanel = (provider: ProviderId, alias: string) => {
    resetLoginPanel();
    setLoginOpen(provider);
    setLoginAlias(alias);
    note(provider, "");
  };

  const saveSecret = async () => {
    if (secretDraft.trim() === "") return;
    setBusy("secret:gitea");
    try {
      const result = await saveClientSecret({ provider: "gitea", secret: secretDraft });
      // Clear the draft before any await that can render again.
      setSecretEditing(false);
      setSecretDraft("");
      setSecretRevealed(false);
      note("gitea", `Client secret saved to ${result.credentialRef}.`);
      await refresh();
    } catch (error) {
      note("gitea", error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const persistCallbackOrigin = async (provider: ProviderId, raw: string) => {
    if (provider === "github") return;
    const draft = raw.trim().replace(/\/+$/u, "");
    if (draft !== "" && !/^https?:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/u.test(draft)) {
      note(provider, "Callback origin must be an origin only, e.g. https://paseo.example.com.");
      return;
    }
    const next: ConnectorValues = { ...values };
    if (provider === "gitea") next.giteaCallbackOrigin = draft;
    else next.cloudflareCallbackOrigin = draft;
    setBusy(`origin:${provider}`);
    const saved = await saveSettings(next, provider, draft === "" ? "Callback origin cleared." : "Callback origin saved.");
    setBusy(null);
    if (saved) {
      setOriginEditing(null);
      setOriginDraft("");
    }
  };

  const saveCallbackOrigin = async (provider: ProviderId) => {
    await persistCallbackOrigin(provider, originDraft);
  };

  const saveCallbackStyle = async (provider: ProviderId, style: "" | "legacy" | "dsh") => {
    const next: ConnectorValues = { ...values };
    if (provider === "gitea") next.giteaCallbackStyle = style;
    else if (provider === "cloudflare") next.cloudflareCallbackStyle = style;
    else return;
    setBusy(`style:${provider}`);
    await saveSettings(next, provider, "Callback path saved.");
    setBusy(null);
  };

  const onLogin = async (provider: ProviderId, alias?: string) => {
    const targetAlias = alias ?? report?.providers.find((entry) => entry.id === provider)?.defaultAlias;
    note(provider, "");
    setBusy(`login:${provider}`);
    try {
      const callback = provider === "gitea"
        ? report?.settings.callback.gitea ?? null
        : provider === "cloudflare"
          ? report?.settings.callback.cloudflare ?? null
          : null;
      const style = provider === "gitea"
        ? report?.settings.giteaCallbackStyle
        : report?.settings.cloudflareCallbackStyle;
      const origin = callback === null
        ? undefined
        : callback.configured
          ? callback.origin
          : tabOrigin !== ""
            ? tabOrigin
            : callback.origin;
      const effectiveStyle: CallbackStyle | undefined = style === "legacy" || style === "dsh"
        ? style
        : origin === undefined
          ? undefined
          : callback?.configured || tabOrigin !== ""
            ? "legacy"
            : "dsh";
      const result = await startLogin({
        provider,
        alias: targetAlias,
        ...(origin === undefined ? {} : { redirectOrigin: origin }),
        ...(effectiveStyle === undefined ? {} : { callbackStyle: effectiveStyle }),
      });
      if (result.mode === "error") {
        note(provider, result.message);
        return;
      }
      if (result.mode === "device") {
        setDeviceCode(result.userCode);
        setDeviceUri(result.verificationUri);
        setLoginPending(provider);
        note(provider, `Waiting for approval of ${result.userCode}…`);
        await openExternalUrl(result.verificationUri);
        return;
      }
      setLoginRedirect(result.redirectUri);
      setLoginPending(provider);
      note(provider, "Waiting for the browser to come back…");
      await openExternalUrl(result.authorizeUrl);
    } catch (error) {
      note(provider, error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const onComplete = async (provider: ProviderId) => {
    const callback = parseCallbackQuery(pasteCode);
    if (callback.code === "" || callback.state === "") {
      note(provider, "Paste the full callback URL; it must contain both code and state.");
      return;
    }
    setBusy(`complete:${provider}`);
    try {
      const result = await completeLogin({ provider, code: callback.code, state: callback.state });
      note(provider, result.message);
      if (result.ok) {
        resetLoginPanel();
        await refresh();
      }
    } catch (error) {
      note(provider, error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const onTest = async (provider: ProviderId, row: AliasState) => {
    setBusy(`test:${provider}:${row.alias}`);
    try {
      const result = await testConnection({ provider, alias: row.alias });
      note(provider, result.message);
      await refresh();
    } catch (error) {
      note(provider, error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const onLogout = async (provider: ProviderId, row: AliasState) => {
    const confirmFn = (globalThis as { confirm?: (message: string) => boolean }).confirm;
    const confirmed = typeof confirmFn === "function" ? confirmFn("Do you want to logout?") : true;
    if (!confirmed) return;
    setBusy(`logout:${provider}:${row.alias}`);
    try {
      const result = await logout({ provider, alias: row.alias });
      note(provider, result.message);
      resetLoginPanel();
      await refresh();
    } catch (error) {
      note(provider, error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const providers = useMemo(() => {
    const byId = new Map<ProviderId, ProviderState>();
    for (const entry of report?.providers ?? []) byId.set(entry.id, entry);
    return PROVIDER_ORDER.map((id) => byId.get(id)).filter((entry): entry is ProviderState => entry !== undefined);
  }, [report]);

  const mapping = providers
    .map((provider) => `${provider.id}: ${provider.aliases.map((row) => `${row.alias} → ${row.credentialRef || "(none)"}`).join(", ")}`)
    .join("  ");

  if (report === null) {
    return (
      <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: contentPadding }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "600" }}>Connector</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, marginTop: 8 }}>
          {loadError ?? "Loading…"}
        </Text>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: contentPadding }}
    >
      <View style={{ width: "100%", maxWidth: 1000, alignSelf: "center", gap: 14 }}>
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "600" }}>Connector</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Credential references for this workspace. Each alias names a Paseo credential reference; the value never
            enters this page.
          </Text>
        </View>

        {loadError !== null ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{loadError}</Text>
        ) : null}
        {notes.page ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{notes.page}</Text> : null}

        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>Providers</Text>

        {providers.map((provider) => {
          const resolvedRows = provider.aliases.filter((row) => row.resolved);
          const allDead = resolvedRows.length > 0 && resolvedRows.every((row) => row.liveness?.state === "expired");
          const cardBadge = allDead ? "EXPIRED — press Login" : resolvedRows.length > 0 ? "resolved" : "not resolved";
          const cardTone = allDead ? "bad" : "muted";
          const providerNote = notes[provider.id] ?? "";
          const loginVisible = loginOpen === provider.id;
          const isBusy = busy !== null;
          const publicClientId = provider.id === "github"
            ? report.settings.githubClientId
            : provider.id === "gitea"
              ? report.settings.giteaClientId
              : report.settings.cloudflareClientId;
          const serverCallback = provider.id === "gitea"
            ? report.settings.callback.gitea
            : provider.id === "cloudflare"
              ? report.settings.callback.cloudflare
              : null;
          const callbackStyleSetting = provider.id === "gitea"
            ? report.settings.giteaCallbackStyle
            : report.settings.cloudflareCallbackStyle;
          // The browser tab is the usual Docker/remote case. Paseo's daemon
          // reserves /api, but serves the legacy app callback, so a tab origin
          // defaults to legacy. Native/no-tab keeps the listener/API default.
          const previewOrigin = serverCallback === null
            ? ""
            : serverCallback.configured
              ? serverCallback.origin
              : tabOrigin !== ""
                ? tabOrigin
                : serverCallback.origin;
          const previewStyle: CallbackStyle = callbackStyleSetting === "legacy" || callbackStyleSetting === "dsh"
            ? callbackStyleSetting
            : serverCallback === null
              ? "legacy"
              : serverCallback.configured || tabOrigin !== ""
                ? "legacy"
                : "dsh";
          const callbackInfo = serverCallback === null
            ? null
            : {
                ...serverCallback,
                origin: previewOrigin,
                uri: connectorCallbackUri(previewOrigin, provider.id as "gitea" | "cloudflare", previewStyle),
                style: previewStyle,
              };
          const loginReady = publicClientId !== "" &&
            (provider.id !== "gitea" || report.settings.giteaClientSecretConfigured);
          return (
            <View key={provider.id} style={cardStyle(theme)}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {PROVIDER_LABEL[provider.id]}
                </Text>
                <Badge text={cardBadge} tone={cardTone} theme={theme} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginLeft: "auto" }}>
                  {`default “${provider.defaultAlias}”`}
                </Text>
              </View>

              {provider.aliases.length === 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>This provider has no alias yet.</Text>
              ) : null}

              {provider.aliases.map((row) => {
                const dead = row.liveness?.state === "expired";
                return (
                  <View key={`${provider.id}:${row.alias}`} style={{ gap: 4 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>{row.alias}</Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: mono }}>
                        {row.credentialRef || "(no reference set)"}
                      </Text>
                      <Badge
                        text={dead ? "EXPIRED — press Login" : row.resolved ? "resolved" : "not resolved"}
                        tone={dead ? "bad" : "muted"}
                        theme={theme}
                      />
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {`auto-renew ${row.refreshResolved ? "on" : "off"}`}
                      </Text>
                      {row.source ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{row.source}</Text>
                      ) : null}

                      <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
                        {row.resolved ? (
                          <Button
                            label="Logout"
                            tone="danger"
                            theme={theme}
                            disabled={isBusy}
                            busy={busy === `logout:${provider.id}:${row.alias}`}
                            onPress={() => void onLogout(provider.id, row)}
                          />
                        ) : (
                          <Button
                            label={loginVisible ? "Cancel" : "Login"}
                            theme={theme}
                            disabled={isBusy}
                            onPress={() => {
                              if (loginVisible) {
                                resetLoginPanel();
                                return;
                              }
                              openLoginPanel(provider.id, row.alias);
                            }}
                          />
                        )}
                        <Button
                          label="Test connection"
                          theme={theme}
                          disabled={!row.resolved || isBusy}
                          busy={busy === `test:${provider.id}:${row.alias}`}
                          onPress={() => void onTest(provider.id, row)}
                        />
                        <Button
                          label="Reference"
                          theme={theme}
                          disabled={isBusy}
                          onPress={() => startEdit(provider.id, row)}
                        />
                      </View>
                    </View>
                    {dead ? (
                      <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                        This token no longer authenticates. Store a fresh value under its reference, or logout and
                        login again.
                      </Text>
                    ) : null}
                  </View>
                );
              })}

              {loginVisible ? (
                <View
                  style={{
                    gap: 8,
                    paddingTop: 8,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {PROVIDER_INSTRUCTIONS[provider.id]}
                  </Text>

                  <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                    <Button
                      label="Guide"
                      theme={theme}
                      onPress={() => setGuideOpen(guideOpen === provider.id ? null : provider.id)}
                    />
                    <Button label="Cancel" theme={theme} onPress={resetLoginPanel} />
                  </View>

                  {guideOpen === provider.id ? (
                    <View
                      style={{
                        gap: 4,
                        padding: 10,
                        borderRadius: 6,
                        backgroundColor: theme.colors.surface2,
                      }}
                    >
                      {PROVIDER_GUIDES[provider.id].map((step, index) => (
                        <Text key={`${provider.id}:guide:${index}`} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          {`${index + 1}. ${step}`}
                        </Text>
                      ))}
                    </View>
                  ) : null}

                  {/* Client ID: public identifier, shown in full once saved. */}
                  {publicClientId !== "" && clientIdEditing !== provider.id ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Client ID:</Text>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: mono }}>
                        {publicClientId}
                      </Text>
                      <Button
                        label="Edit"
                        theme={theme}
                        disabled={isBusy}
                        onPress={() => {
                          setClientIdEditing(provider.id);
                          setClientIdDraft(publicClientId);
                        }}
                      />
                    </View>
                  ) : (
                    <View style={{ gap: 4 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Client ID</Text>
                      <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <TextField
                          accessibilityLabel="OAuth client ID"
                          onChangeText={setClientIdDraft}
                          placeholder="public client ID"
                          theme={theme}
                          value={clientIdDraft}
                        />
                        <Button
                          label="Save"
                          tone="primary"
                          theme={theme}
                          disabled={isBusy || clientIdDraft.trim() === ""}
                          busy={busy === `clientid:${provider.id}`}
                          onPress={() => void saveClientId(provider.id)}
                        />
                        {clientIdEditing === provider.id ? (
                          <Button
                            label="Cancel"
                            theme={theme}
                            onPress={() => {
                              setClientIdEditing(null);
                              setClientIdDraft("");
                            }}
                          />
                        ) : null}
                      </View>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Public OAuth client identifier. It travels in the authorize URL and is not a secret.
                      </Text>
                    </View>
                  )}

                  {/* Gitea is the one provider with an application client secret. */}
                  {provider.id === "gitea" ? (
                    report.settings.giteaClientSecretConfigured && !secretEditing ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>
                          Saved — a client secret is stored.
                        </Text>
                        <Button
                          label="Replace"
                          theme={theme}
                          disabled={isBusy}
                          onPress={() => {
                            setSecretEditing(true);
                            setSecretDraft("");
                            setSecretRevealed(false);
                          }}
                        />
                      </View>
                    ) : (
                      <View style={{ gap: 4 }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          Application client secret
                        </Text>
                        <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                          <TextField
                            accessibilityLabel="Gitea client secret"
                            onChangeText={setSecretDraft}
                            placeholder="client secret"
                            secureTextEntry={!secretRevealed}
                            theme={theme}
                            value={secretDraft}
                          />
                          <Button
                            label={secretRevealed ? "Hide" : "Show"}
                            theme={theme}
                            onPress={() => setSecretRevealed((value) => !value)}
                          />
                          <Button
                            label="Save secret"
                            tone="primary"
                            theme={theme}
                            disabled={isBusy || secretDraft.trim() === ""}
                            busy={busy === "secret:gitea"}
                            onPress={() => void saveSecret()}
                          />
                          {secretEditing ? (
                            <Button
                              label="Cancel"
                              theme={theme}
                              onPress={() => {
                                setSecretEditing(false);
                                setSecretDraft("");
                                setSecretRevealed(false);
                              }}
                            />
                          ) : null}
                        </View>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                          The value is written once through its credential reference and is never shown again.
                        </Text>
                      </View>
                    )
                  ) : null}

                  {callbackInfo !== null ? (
                    <View
                      style={{
                        gap: 6,
                        paddingTop: 8,
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Callback URI to register on the OAuth2 application
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: mono }}>
                          {callbackInfo.uri}
                        </Text>
                        <Button label="Copy" theme={theme} onPress={() => void copyText(callbackInfo.uri)} />
                      </View>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {callbackInfo.style === "dsh"
                          ? "API path. On a page origin, the reverse proxy must forward this path to the Connector listener on port 53682."
                          : tabOrigin !== ""
                            ? "Legacy path served by the Paseo app on this tab's origin; it is also answered by the Connector listener."
                            : "Legacy path served by the Paseo app and also answered by the Connector listener."}
                      </Text>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Callback path</Text>
                        {(["", "legacy", "dsh"] as const).map((style) => (
                          <Button
                            key={`${provider.id}:style:${style || "auto"}`}
                            label={style === "" ? "Auto" : style === "legacy" ? "Legacy" : "API path"}
                            tone={callbackStyleSetting === style ? "primary" : "plain"}
                            theme={theme}
                            disabled={isBusy}
                            busy={busy === `style:${provider.id}`}
                            onPress={() => void saveCallbackStyle(provider.id, style)}
                          />
                        ))}
                      </View>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Callback origin</Text>
                        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: mono }}>
                          {callbackInfo.configured
                            ? callbackInfo.origin
                            : tabOrigin !== ""
                              ? "(derived from this tab)"
                              : "(derived from listener)"}
                        </Text>
                        <Button
                          label="Edit"
                          theme={theme}
                          disabled={isBusy}
                          onPress={() => {
                            setOriginEditing(provider.id);
                            setOriginDraft(callbackInfo.origin);
                          }}
                        />
                        {tabOrigin !== "" && callbackInfo.configured && callbackInfo.origin !== tabOrigin ? (
                          <Button
                            label="Use this tab"
                            theme={theme}
                            disabled={isBusy}
                            busy={busy === `origin:${provider.id}`}
                            onPress={() => void persistCallbackOrigin(provider.id, "")}
                          />
                        ) : null}
                      </View>
                      {originEditing === provider.id ? (
                        <View style={{ gap: 4 }}>
                          <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                            <TextField
                              accessibilityLabel="Callback origin"
                              onChangeText={setOriginDraft}
                              placeholder="https://paseo.example.com"
                              theme={theme}
                              value={originDraft}
                            />
                            <Button
                              label="Save"
                              tone="primary"
                              theme={theme}
                              disabled={isBusy}
                              busy={busy === `origin:${provider.id}`}
                              onPress={() => void saveCallbackOrigin(provider.id)}
                            />
                            <Button
                              label="Cancel"
                              theme={theme}
                              onPress={() => {
                                setOriginEditing(null);
                                setOriginDraft("");
                              }}
                            />
                          </View>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                            Origin only, no path. Clearing it falls back to this tab's origin, or the listener
                            when no tab is available; the plugin appends the callback path itself.
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : null}

                  {loginPending === provider.id ? (
                    <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                      Waiting for the provider. Approve the request in the browser tab that opened.
                    </Text>
                  ) : (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Button
                        label={provider.id === "github" ? "Start device flow" : "Login"}
                        tone="primary"
                        theme={theme}
                        disabled={isBusy || !loginReady}
                        busy={busy === `login:${provider.id}`}
                        onPress={() => void onLogin(provider.id, loginAlias ?? provider.defaultAlias)}
                      />
                      {!loginReady ? (
                        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                          {publicClientId === ""
                            ? "Save the public Client ID first."
                            : "Save the application client secret first."}
                        </Text>
                      ) : null}
                    </View>
                  )}

                  {deviceCode !== null ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Enter this code at</Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: 30,
                            fontWeight: "700",
                            letterSpacing: 4,
                            fontFamily: mono,
                          }}
                        >
                          {formatUserCode(deviceCode)}
                        </Text>
                        <Button label="Copy" theme={theme} onPress={() => void copyText(deviceCode)} />
                      </View>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: mono }}>
                        {deviceUri}
                      </Text>
                      <View style={{ flexDirection: "row" }}>
                        <Button
                          label="Open github.com/login/device"
                          theme={theme}
                          onPress={() => void openExternalUrl(deviceUri)}
                        />
                      </View>
                    </View>
                  ) : null}

                  {loginPending === provider.id && provider.id !== "github" ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        If the tab did not finish by itself, paste the full callback URL (it contains code and
                        state).
                      </Text>
                      <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                        <TextField
                          accessibilityLabel="Callback URL"
                          onChangeText={setPasteCode}
                          placeholder="https://…/callback?code=…&state=…"
                          theme={theme}
                          value={pasteCode}
                        />
                        <Button
                          label="Finish"
                          tone="primary"
                          theme={theme}
                          disabled={isBusy || pasteCode.trim() === ""}
                          busy={busy === `complete:${provider.id}`}
                          onPress={() => void onComplete(provider.id)}
                        />
                      </View>
                    </View>
                  ) : null}

                  {loginRedirect !== null ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: mono }}>
                      {loginRedirect}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              {provider.id === "gitea" ? (
                <View
                  style={{
                    gap: 6,
                    paddingTop: 4,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Base URL</Text>
                  <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                    <TextField
                      accessibilityLabel="Gitea base URL"
                      onChangeText={(text) => {
                        setBaseTouched(true);
                        setBaseDraft(text);
                      }}
                      placeholder="https://git.example.com"
                      theme={theme}
                      value={baseDraft}
                    />
                    <Button
                      label="Save URL"
                      theme={theme}
                      disabled={isBusy}
                      busy={busy === "url"}
                      onPress={() => void saveBaseUrl()}
                    />
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    Self-hosted origin, e.g. https://git.example.com. Never carries a token.
                  </Text>
                </View>
              ) : null}

              <View style={{ flexDirection: "row" }}>
                <Button
                  label={editing === provider.id ? "Cancel" : "Set reference"}
                  tone={editing === provider.id ? "plain" : "primary"}
                  theme={theme}
                  disabled={isBusy}
                  onPress={() => {
                    if (editing === provider.id) {
                      setEditing(null);
                    } else {
                      startEdit(provider.id, provider.aliases[0]);
                    }
                  }}
                />
              </View>

              {editing === provider.id ? (
                <View
                  style={{
                    gap: 6,
                    paddingTop: 8,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                    <View style={{ flex: 1, minWidth: 140 }}>
                      <TextField
                        accessibilityLabel="Alias"
                        onChangeText={setAliasDraft}
                        placeholder="default"
                        theme={theme}
                        value={aliasDraft}
                      />
                    </View>
                    <View style={{ flex: 2, minWidth: 180 }}>
                      <TextField
                        accessibilityLabel="Credential reference"
                        onChangeText={setRefDraft}
                        placeholder="GITHUB_TOKEN"
                        theme={theme}
                        value={refDraft}
                      />
                    </View>
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    A credential reference NAME that Paseo resolves. Storing the credential itself happens in Paseo,
                    not here.
                  </Text>
                  <View style={{ flexDirection: "row" }}>
                    <Button
                      label="Save"
                      tone="primary"
                      theme={theme}
                      disabled={isBusy || refDraft.trim() === "" || aliasDraft.trim() === ""}
                      busy={busy === `ref:${provider.id}`}
                      onPress={() => void saveReference(provider.id)}
                    />
                  </View>
                </View>
              ) : null}

              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Manage the token in Paseo credentials / environment.
              </Text>
              {providerNote !== "" ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{providerNote}</Text>
              ) : null}
            </View>
          );
        })}

        <View style={{ ...cardStyle(theme), gap: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            This plugin stores credential REFERENCE names only. The credential values live in Paseo —
            .credential.yaml, the environment, or a .env — and are resolved per call:
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: mono }}>
            {report.storePath}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: mono }}>{mapping}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingTop: 2 }}>
            Repository, file, CI, issue and pull-request actions run through the connector_* agent tools, not this
            page.
          </Text>
        </View>
      </View>
    </ScrollView>
  );
}
