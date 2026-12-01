import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { openExternalUrl, useRpc, useSettings } from "@getpaseo/plugin/client";
import { SettingsInput, copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import {
  connectorLoginCompleteRpc,
  connectorLoginPollRpc,
  connectorLoginStartRpc,
  connectorLogoutRpc,
  connectorStatusRpc,
  connectorTestRpc,
  type ProviderState,
} from "../shared/contracts";
import { connectorSettings, EMPTY_CONNECTOR_VALUES, type ConnectorValues } from "../shared/settings";

type ProviderId = "github" | "gitea" | "cloudflare";

const PROVIDERS: { id: ProviderId; label: string; helper: string }[] = [
  {
    id: "github",
    label: "GitHub",
    helper: "Device flow. Paseo shows a code you approve on github.com — no token is typed here.",
  },
  {
    id: "cloudflare",
    label: "Cloudflare",
    helper: "Authorization code with PKCE. The client is public, so there is no client secret.",
  },
  {
    id: "gitea",
    label: "Gitea",
    helper: "Authorization code. Point it at your instance and its OAuth2 application.",
  },
];

/* -------------------------------------------------------------- primitives */

function Badge({ text, tone, theme }: { text: string; tone: "muted" | "ok" | "bad" | "warn"; theme: PluginScreenProps["theme"] }) {
  const color =
    tone === "ok" ? theme.colors.statusSuccess : tone === "bad" ? theme.colors.statusDanger : tone === "warn" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
  return (
    <View
      style={{
        borderColor: color,
        borderWidth: 1,
        borderRadius: 6,
        paddingHorizontal: 6,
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
  theme,
}: {
  label: string;
  onPress: () => void;
  tone?: "plain" | "primary" | "danger";
  disabled?: boolean;
  theme: PluginScreenProps["theme"];
}) {
  const color = tone === "danger" ? theme.colors.statusDanger : tone === "primary" ? theme.colors.accentForeground : theme.colors.foreground;
  const background = tone === "primary" ? theme.colors.accent : theme.colors.surface1;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        backgroundColor: background,
        borderColor: tone === "danger" ? theme.colors.statusDanger : theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 12,
        paddingVertical: 7,
        marginRight: 8,
        marginTop: 6,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

function Card({ children, theme }: { children: React.ReactNode; theme: PluginScreenProps["theme"] }) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 14,
        marginBottom: 12,
      }}
    >
      {children}
    </View>
  );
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

  const [draft, setDraft] = useState<ConnectorValues>(EMPTY_CONNECTOR_VALUES);
  const [providers, setProviders] = useState<ProviderState[]>([]);
  const [callbackBase, setCallbackBase] = useState<string | null>(null);
  const [device, setDevice] = useState<{ provider: ProviderId; userCode: string; verificationUri: string } | null>(null);
  const [waiting, setWaiting] = useState<ProviderId | null>(null);
  const [busy, setBusy] = useState<ProviderId | null>(null);
  const [pasteCode, setPasteCode] = useState("");
  const [notice, setNotice] = useState<{ text: string; tone: "ok" | "bad" | "muted" } | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const revision = settings.status === "ready" ? settings.revision : null;

  useEffect(() => {
    if (settings.status === "ready") setDraft(settings.values);
  }, [revision]);

  const refresh = async () => {
    try {
      const state = await readStatus({});
      setProviders(state.providers);
      setCallbackBase(state.callbackBase);
      // Restore the card for a login the daemon is still watching, so a page
      // reload mid-approval does not look like "nothing happened".
      const pending = state.pendingLogin;
      if (pending) {
        if (pending.status === "pending" && pending.userCode) {
          setDevice({
            provider: "github",
            userCode: pending.userCode,
            verificationUri: pending.verificationUri ?? "https://github.com/login/device",
          });
          setNotice({ text: pending.message, tone: "muted" });
        } else if (pending.status !== "pending") {
          setDevice(null);
          setWaiting(null);
          setNotice({ text: pending.message, tone: pending.status === "connected" ? "ok" : "bad" });
        }
      }
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), tone: "bad" });
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    const provider = device?.provider ?? waiting;
    if (!provider) return;
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(() => {
      void (async () => {
        let result;
        try {
          result = await pollLogin({ provider });
        } catch (error) {
          setNotice({ text: error instanceof Error ? error.message : String(error), tone: "bad" });
          return;
        }
        if (result.status === "connected") {
          setNotice({ text: result.message, tone: "ok" });
          setDevice(null);
          setWaiting(null);
          setPasteCode("");
          if (timer.current) clearInterval(timer.current);
          await refresh();
        } else if (result.status === "error") {
          setNotice({ text: result.message, tone: "bad" });
          setDevice(null);
          setWaiting(null);
          if (timer.current) clearInterval(timer.current);
        }
      })();
    }, 2000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [device?.provider, waiting]);

  const setField = (key: keyof ConnectorValues, value: string | number) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const saveConfig = async () => {
    if (settings.status !== "ready") return;
    const ok = await settings.save(draft, settings.revision);
    setNotice({ text: ok ? "Configuration saved." : (settings.saveError ?? "Save failed."), tone: ok ? "ok" : "bad" });
    await refresh();
  };

  const onLogin = async (provider: ProviderId) => {
    setNotice(null);
    let result;
    try {
      result = await startLogin({ provider });
    } catch (error) {
      setNotice({ text: error instanceof Error ? error.message : String(error), tone: "bad" });
      return;
    }
    if (result.mode === "error") {
      setNotice({ text: result.message, tone: "bad" });
      return;
    }
    if (result.mode === "device") {
      setDevice({ provider, userCode: result.userCode, verificationUri: result.verificationUri });
      setNotice({ text: `Waiting for approval of ${result.userCode}…`, tone: "muted" });
      void openExternalUrl(result.verificationUri);
      return;
    }
    setWaiting(provider);
    setNotice({ text: "Waiting for the browser to come back…", tone: "muted" });
    void openExternalUrl(result.authorizeUrl);
  };

  const onTest = async (provider: ProviderId) => {
    setBusy(provider);
    const result = await testConnection({ provider });
    setBusy(null);
    setNotice({ text: result.message, tone: result.ok ? "ok" : "bad" });
    await refresh();
  };

  const onLogout = async (provider: ProviderId) => {
    await logout({ provider });
    setNotice({ text: `Signed out of ${provider}.`, tone: "muted" });
    await refresh();
  };

  const stateFor = (id: string) => providers.find((provider) => provider.id === id) ?? null;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 4 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 18, marginRight: 12 }}>Connector</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh status"
          onPress={() => void refresh()}
          style={{
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 6,
            paddingHorizontal: 8,
            paddingVertical: 3,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Refresh</Text>
        </Pressable>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginBottom: 14 }}>
        {notice ? notice.text : "Sign in with a provider. Credentials are created by a login and stored on the daemon."}
      </Text>

      {device ? (
        <Card theme={theme}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, marginBottom: 6 }}>Approve on GitHub</Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 26, letterSpacing: 2, marginBottom: 6 }}>{device.userCode}</Text>
          <Button
            label="Open github.com/login/device"
            tone="primary"
            theme={theme}
            onPress={() => {
              void openExternalUrl(device.verificationUri);
            }}
          />
        </Card>
      ) : null}

      {PROVIDERS.map((provider) => {
        const state = stateFor(provider.id);
        const connected = state?.connected ?? false;
        const inFlight = waiting === provider.id || device?.provider === provider.id;
        return (
          <Card key={provider.id} theme={theme}>
            {/* header: name + resolved badge */}
            <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 15, marginRight: 8 }}>{provider.label}</Text>
              <Badge
                text={connected ? "resolved" : inFlight ? "pending" : "not connected"}
                tone={connected ? "ok" : inFlight ? "warn" : "muted"}
                theme={theme}
              />
            </View>

            {/* reference row, mirroring the DSH card */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", marginBottom: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginRight: 8 }}>default</Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 12, marginRight: 6 }}>
                {state?.credentialRef ?? "—"}
              </Text>
              <Badge text={connected ? "resolved" : "missing"} tone={connected ? "ok" : "muted"} theme={theme} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginRight: 8 }}>
                auto-renew {state?.autoRenew ? "on" : "off"}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{state?.storedAt ?? "file"}</Text>
            </View>

            {connected ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, marginBottom: 2 }}>
                {state?.login ? `Signed in as ${state.login}` : "Signed in"}
              </Text>
            ) : null}

            <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 4 }}>
              {connected ? (
                <Button label="Logout" tone="danger" theme={theme} onPress={() => void onLogout(provider.id)} />
              ) : (
                <Button
                  label={inFlight ? "Waiting…" : "Login"}
                  tone="primary"
                  disabled={inFlight}
                  theme={theme}
                  onPress={() => void onLogin(provider.id)}
                />
              )}
              <Button
                label={busy === provider.id ? "Testing…" : "Test connection"}
                disabled={!connected || busy === provider.id}
                theme={theme}
                onPress={() => void onTest(provider.id)}
              />
            </View>

            {/* setup fields — public configuration only, never a token */}
            {!connected ? (
              <View style={{ marginTop: 8 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 2 }}>
                  {provider.id === "gitea" ? "Instance URL" : "OAuth client ID"}
                </Text>
                {provider.id === "gitea" ? (
                  <SettingsInput
                    initialValue={draft.giteaBaseUrl}
                    placeholder="https://git.example.com"
                    onChangeText={(text) => setField("giteaBaseUrl", text)}
                  />
                ) : (
                  <SettingsInput
                    initialValue={provider.id === "github" ? draft.githubClientId : draft.cloudflareClientId}
                    placeholder="Public client id"
                    onChangeText={(text) =>
                      setField(provider.id === "github" ? "githubClientId" : "cloudflareClientId", text)
                    }
                  />
                )}
                {provider.id === "gitea" ? (
                  <>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6, marginBottom: 2 }}>
                      Client ID / secret
                    </Text>
                    <SettingsInput
                      initialValue={draft.giteaClientId}
                      placeholder="Client id"
                      onChangeText={(text) => setField("giteaClientId", text)}
                    />
                    <SettingsInput
                      initialValue={draft.giteaClientSecret}
                      placeholder="Client secret"
                      secureTextEntry
                      onChangeText={(text) => setField("giteaClientSecret", text)}
                    />
                  </>
                ) : null}
                {provider.id !== "github" ? (
                  <>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6, marginBottom: 2 }}>
                      Or paste the code from the callback URL
                    </Text>
                    <SettingsInput initialValue={pasteCode} placeholder="code from ?code=…" onChangeText={setPasteCode} />
                    <Button
                      label="Finish"
                      theme={theme}
                      disabled={pasteCode.trim().length === 0}
                      onPress={() => {
                        void (async () => {
                          const result = await completeLogin({ provider: provider.id, code: pasteCode });
                          setNotice({ text: result.message, tone: result.ok ? "ok" : "bad" });
                          if (result.ok) {
                            setWaiting(null);
                            setPasteCode("");
                            await refresh();
                          }
                        })();
                      }}
                    />
                  </>
                ) : null}
                <Button label="Save configuration" theme={theme} onPress={() => void saveConfig()} />
              </View>
            ) : null}

            {provider.id !== "github" && callbackBase ? (
              <View style={{ marginTop: 8 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 2 }}>
                  Register this redirect URI on the OAuth app (exact match)
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 11, marginRight: 8 }}>
                    {`${callbackBase}/oauth/callback/${provider.id}`}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Copy redirect URI"
                    onPress={() => void copyText(`${callbackBase}/oauth/callback/${provider.id}`)}
                    style={{
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>Copy</Text>
                  </Pressable>
                </View>
              </View>
            ) : null}

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 8 }}>{provider.helper}</Text>
          </Card>
        );
      })}

      <Card theme={theme}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, marginBottom: 6 }}>Redirect landing</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 4 }}>
          {callbackBase ? `Listening on ${callbackBase}` : "Callback origin not resolved yet"}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginBottom: 2 }}>Callback origin</Text>
        <SettingsInput
          initialValue={draft.oauthCallbackOrigin}
          placeholder="https://paseo.example.com"
          onChangeText={(text) => setField("oauthCallbackOrigin", text)}
        />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6, marginBottom: 2 }}>Callback port</Text>
        <SettingsInput
          initialValue={String(draft.oauthPort)}
          placeholder="53682"
          onChangeText={(text) => {
            const parsed = Number.parseInt(text, 10);
            setField("oauthPort", Number.isFinite(parsed) ? parsed : 53682);
          }}
        />
        <Button label="Save" theme={theme} onPress={() => void saveConfig()} />
      </Card>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        Tools: connector_status, connector_repos_list, connector_repo_actions, connector_file, connector_cloudflare.
      </Text>
    </ScrollView>
  );
}
