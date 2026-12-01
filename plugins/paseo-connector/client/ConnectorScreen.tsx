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
  connectorStatusRpc,
  connectorTestRpc,
  type AliasState,
  type ProviderState,
} from "../shared/contracts";
import { connectorSettings, EMPTY_CONNECTOR_VALUES, type ConnectorValues } from "../shared/settings";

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
    "Gitea uses an OAuth2 authorization-code flow. The application's client secret is read from its credential reference at exchange time, never from this page.",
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
  const [deviceCode, setDeviceCode] = useState<string | null>(null);
  const [deviceUri, setDeviceUri] = useState("https://github.com/login/device");
  const [loginPending, setLoginPending] = useState<ProviderId | null>(null);
  const [loginRedirect, setLoginRedirect] = useState<string | null>(null);
  const [pasteCode, setPasteCode] = useState("");
  const [clientIdDraft, setClientIdDraft] = useState("");
  const [clientIdEditing, setClientIdEditing] = useState<ProviderId | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const restored = useRef(false);

  const mono = Platform.select({ ios: "Menlo", default: "monospace" });
  const contentPadding = layout.compact ? 16 : 24;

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
    if (settings.values.giteaClientSecret !== "" && report.settings.giteaClientSecretConfigured) {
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
            setLoginPending(null);
            setLoginOpen(null);
            setDeviceCode(null);
            setLoginRedirect(null);
            setPasteCode("");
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

  const onLogin = async (provider: ProviderId, row?: AliasState) => {
    const alias = row?.alias;
    note(provider, "");
    setBusy(`login:${provider}`);
    try {
      const result = await startLogin({ provider, alias });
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
    setBusy(`complete:${provider}`);
    try {
      const result = await completeLogin({ provider, code: pasteCode.trim() });
      note(provider, result.message);
      if (result.ok) {
        setPasteCode("");
        setLoginRedirect(null);
        setLoginPending(null);
        setLoginOpen(null);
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
      setLoginOpen(null);
      setLoginPending(null);
      setDeviceCode(null);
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
            Credential references for this workspace. Each alias names a DSH credential reference; the value never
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
                                setLoginOpen(null);
                                setLoginPending(null);
                                setDeviceCode(null);
                                return;
                              }
                              setLoginOpen(provider.id);
                              setDeviceCode(null);
                              setLoginRedirect(null);
                              setPasteCode("");
                              setClientIdDraft("");
                              setClientIdEditing(null);
                              void onLogin(provider.id, row);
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
                    gap: 6,
                    paddingTop: 8,
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {PROVIDER_INSTRUCTIONS[provider.id]}
                  </Text>

                  {loginConfigured(provider.id, report) ? null : (
                    <View style={{ gap: 4 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Public OAuth client id
                      </Text>
                      {clientIdEditing === provider.id ? (
                        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                          <TextField
                            accessibilityLabel="OAuth client id"
                            onChangeText={setClientIdDraft}
                            placeholder="public client id"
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
                          <Button
                            label="Cancel"
                            theme={theme}
                            onPress={() => {
                              setClientIdEditing(null);
                              setClientIdDraft("");
                            }}
                          />
                        </View>
                      ) : (
                        <View style={{ flexDirection: "row" }}>
                          <Button
                            label="Set client ID"
                            theme={theme}
                            disabled={isBusy}
                            onPress={() => {
                              setClientIdEditing(provider.id);
                              setClientIdDraft("");
                            }}
                          />
                        </View>
                      )}
                    </View>
                  )}

                  {provider.id === "github" && loginPending === null && loginConfigured(provider.id, report) ? (
                    <View style={{ flexDirection: "row" }}>
                      <Button
                        label="Start device flow"
                        tone="primary"
                        theme={theme}
                        disabled={isBusy}
                        busy={busy === `login:${provider.id}`}
                        onPress={() => void onLogin(provider.id, provider.aliases[0])}
                      />
                    </View>
                  ) : null}

                  {provider.id === "gitea" && !report.settings.giteaClientSecretConfigured ? (
                    <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
                      The Gitea client secret reference is not resolving. Store GITEA_CLIENT_SECRET in DSH
                      credentials, the environment, or a .env before finishing the login.
                    </Text>
                  ) : null}

                  {provider.id !== "github" && loginRedirect !== null ? (
                    <View style={{ gap: 2 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Register this redirect URI on the OAuth app (exact match)
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: mono }}>
                          {loginRedirect}
                        </Text>
                        <Button
                          label="Copy"
                          theme={theme}
                          onPress={() => void copyText(loginRedirect)}
                        />
                      </View>
                    </View>
                  ) : null}

                  {deviceCode !== null ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        Enter this code at
                      </Text>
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

                  {provider.id !== "github" && loginPending !== null ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        After approving, paste the code from the callback URL if the tab did not finish by itself.
                      </Text>
                      <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                        <TextField
                          accessibilityLabel="Authorization code"
                          onChangeText={setPasteCode}
                          placeholder="code from ?code=…"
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

                  {provider.id !== "github" && loginPending === null ? (
                    <View style={{ flexDirection: "row" }}>
                      <Button
                        label="Login"
                        tone="primary"
                        theme={theme}
                        disabled={isBusy}
                        busy={busy === `login:${provider.id}`}
                        onPress={() => void onLogin(provider.id, provider.aliases[0])}
                      />
                    </View>
                  ) : null}

                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <Button
                      label="Cancel"
                      theme={theme}
                      onPress={() => {
                        setLoginOpen(null);
                        setLoginPending(null);
                        setDeviceCode(null);
                        setLoginRedirect(null);
                        setPasteCode("");
                      }}
                    />
                  </View>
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
                    A credential reference NAME that DSH resolves. Storing the credential itself happens in DSH, not
                    here.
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
                Manage the token in DSH credentials / environment.
              </Text>
              {providerNote !== "" ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{providerNote}</Text>
              ) : null}
            </View>
          );
        })}

        <View style={{ ...cardStyle(theme), gap: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            This plugin stores credential REFERENCE names only. The credential values live in DSH —
            .credentials.yaml, the environment, or a .env — and are resolved per call:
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

function loginConfigured(provider: ProviderId, report: Report): boolean {
  if (provider === "github") return report.settings.githubClientIdConfigured;
  if (provider === "gitea") return report.settings.giteaClientIdConfigured;
  return report.settings.cloudflareClientIdConfigured;
}
