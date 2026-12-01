/**
 * OmniRoute Web Search — the settings card.
 *
 * The DSH client card, rebuilt on Paseo's settings screen with React Native:
 * the same six groups and every field, the `overridden` badge and per-field
 * `reset`, the Drafts/Discard/Save footer, and the three buttons — Check quota,
 * List search providers, List fetch providers — with the same quota report and
 * provider table.
 *
 * Credentials are write-only in the card: a stored `apiKey` is never shown,
 * the field renders empty with "(stored — leave blank to keep)", and leaving it
 * blank keeps the stored value while a Save writes every other field.
 */

import type { PluginTheme } from "@getpaseo/plugin";
import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import type { ProviderCatalogEntry } from "../shared/contracts";
import { providersRpc, quotaRpc } from "../shared/contracts";
import {
  DEFAULT_VALUES,
  GROUPS,
  NUMERIC_KEYS,
  SECRET_KEYS,
  defaultValues,
  omnirouteSettings,
  type FieldKey,
  type OmnirouteValues,
} from "../shared/settings";

const COPY = {
  overridden: "overridden",
  reset: "reset",
  invalid: "Invalid value — fix the draft before saving.",
  loading: "Waiting for the configuration document…",
  invalidStored: "Stored settings are invalid: ",
  saveFailed: "Save failed — the drafts are kept for correction.",
  discard: "Discard",
  save: "Save",
  saving: "Saving…",
  unsaved: "unsaved",
  noProviders: "No providers",
  checking: "Checking…",
  loadingList: "Loading…",
  checkQuota: "Check quota",
  listSearch: "List search providers",
  listFetch: "List fetch providers",
  secretPlaceholder: "(stored — leave blank to keep)",
};

const CARD_TITLE = "OmniRoute Web Search";
const CARD_DESC = "Search · fetch · rerank · embeddings · quota via the OmniRoute gateway";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

const TABLE_WIDTHS: Record<string, number> = {
  provider: 150,
  "used (exact)": 90,
  "monthly cap": 100,
  "monthly cap (exact)": 130,
  used: 90,
  "used (upstream)": 105,
  status: 95,
  note: 240,
  name: 150,
  id: 150,
  cap: 70,
  "cost/query": 85,
  types: 150,
  formats: 140,
};

function widthFor(header: string): number {
  return TABLE_WIDTHS[header.trim().toLowerCase()] ?? 110;
}

/* --------------------------------------------------------------- primitives */

function Badge({ label, theme }: { label: string; theme: PluginTheme }) {
  return (
    <View
      style={{
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 999,
        paddingHorizontal: 7,
        paddingVertical: 1,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>{label}</Text>
    </View>
  );
}

function CardButton({
  label,
  onPress,
  disabled,
  theme,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  theme: PluginTheme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      style={{
        backgroundColor: theme.colors.accent,
        borderRadius: 8,
        opacity: disabled ? 0.5 : 1,
        paddingHorizontal: 12,
        paddingVertical: 6,
      }}
    >
      <Text
        style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function GhostButton({
  label,
  onPress,
  disabled,
  primary,
  theme,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
  theme: PluginTheme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled === true }}
      disabled={disabled}
      onPress={onPress}
      style={{
        backgroundColor: primary ? theme.colors.accent : "transparent",
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        opacity: disabled ? 0.5 : 1,
        paddingHorizontal: primary ? 14 : 10,
        paddingVertical: 6,
      }}
    >
      <Text
        style={{
          color: primary ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 12,
          fontWeight: primary ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/* ------------------------------------------------------------------- tables */

function Table({
  headers,
  rows,
  theme,
  monoColumn,
}: {
  headers: string[];
  rows: string[][];
  theme: PluginTheme;
  monoColumn?: number;
}) {
  const widths = headers.map(widthFor);
  const totalWidth = widths.reduce((sum, width) => sum + width, 0);
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 6 }}>
      <View
        style={{
          minWidth: totalWidth,
          borderColor: theme.colors.border,
          borderRadius: 6,
          borderWidth: 1,
          overflow: "hidden",
        }}
      >
        <View style={{ backgroundColor: theme.colors.surface2, flexDirection: "row" }}>
          {headers.map((header, index) => (
            <View
              key={header + index}
              style={{ paddingHorizontal: 6, paddingVertical: 4, width: widths[index] }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {header}
              </Text>
            </View>
          ))}
        </View>
        {rows.map((row, rowIndex) => (
          <View
            key={rowIndex}
            style={{
              borderColor: theme.colors.border,
              borderTopWidth: 1,
              flexDirection: "row",
            }}
          >
            {headers.map((_, columnIndex) => (
              <View
                key={columnIndex}
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 4,
                  width: widths[columnIndex],
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontFamily: columnIndex === monoColumn ? MONO_FONT : undefined,
                    fontSize: 11,
                  }}
                >
                  {row[columnIndex] ?? ""}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

/* --------------------------------------------------- check_quota report view */

function stripMarkdown(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/gu, "$1").replace(/`([^`]+)`/gu, "$1");
}

function ReportMarkdown({ markdown, theme }: { markdown: string; theme: PluginTheme }) {
  const nodes = useMemo(() => {
    const output: ReactNode[] = [];
    let tableRows: string[][] = [];
    const flushTable = () => {
      if (tableRows.length < 2) {
        tableRows = [];
        return;
      }
      const header = tableRows[0].map((cell) => cell.replace(/^\s*|\s*$/gu, ""));
      const bodyRows = tableRows.slice(2); // skip separator row
      output.push(
        <Table key={`table-${output.length}`} headers={header} rows={bodyRows} theme={theme} />,
      );
      tableRows = [];
    };
    for (const raw of String(markdown).split("\n")) {
      const line = raw.replace(/\s+$/u, "");
      if (/^\s*\|.*\|\s*$/u.test(line)) {
        tableRows.push(
          line
            .replace(/^\s*\|/u, "")
            .replace(/\|\s*$/u, "")
            .split("|"),
        );
        continue;
      }
      flushTable();
      if (line.trim() === "") continue;
      if (line.startsWith("###")) {
        output.push(
          <Text
            key={`heading-${output.length}`}
            style={{
              color: theme.colors.foreground,
              fontSize: 12,
              fontWeight: "600",
              marginBottom: 4,
              marginTop: 10,
            }}
          >
            {stripMarkdown(line.replace(/^#+\s*/u, ""))}
          </Text>,
        );
      } else if (line.startsWith("- ")) {
        output.push(
          <Text
            key={`note-${output.length}`}
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              marginVertical: 2,
            }}
          >
            {"• " + stripMarkdown(line.slice(2))}
          </Text>,
        );
      } else {
        output.push(
          <Text
            key={`line-${output.length}`}
            style={{ color: theme.colors.foreground, fontSize: 12, marginVertical: 2 }}
          >
            {stripMarkdown(line)}
          </Text>,
        );
      }
    }
    flushTable();
    return output;
  }, [markdown, theme]);

  return <View>{nodes}</View>;
}

/* -------------------------------------------------------- provider catalog view */

function ProviderTable({
  providers,
  theme,
}: {
  providers: ProviderCatalogEntry[];
  theme: PluginTheme;
}) {
  if (providers.length === 0) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {COPY.noProviders}
      </Text>
    );
  }
  const kind = providers[0].kind === "fetch" ? "Fetch" : "Search";
  const hasFormats = providers.some((provider) => provider.fetchFormats.length > 0);
  const hasSearchTypes = providers.some((provider) => provider.searchTypes.length > 0);
  const capLabel = (provider: ProviderCatalogEntry): string => {
    if (typeof provider.cap !== "number") return "—";
    return provider.cap >= 999000 ? "∞" : String(provider.cap);
  };
  const headers = ["Name", "ID", "Cap", "Cost/query", "Status"];
  if (hasSearchTypes) headers.push("Types");
  if (hasFormats) headers.push("Formats");
  const rows = providers.map((provider) => {
    const cells = [
      provider.name || provider.id,
      provider.id,
      capLabel(provider),
      "$" + Number(provider.costPerQuery ?? 0).toFixed(4),
      provider.status ?? "—",
    ];
    if (hasSearchTypes) cells.push(provider.searchTypes.join(", "));
    if (hasFormats) cells.push(provider.fetchFormats.join(", "));
    return cells;
  });
  return (
    <View style={{ marginTop: 8 }}>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
          marginBottom: 4,
          marginTop: 10,
        }}
      >
        {kind + " providers (" + providers.length + ")"}
      </Text>
      <Table headers={headers} rows={rows} theme={theme} monoColumn={1} />
    </View>
  );
}

/* --------------------------------------------------------------- field draft */

type ParsedField =
  | { kind: "clear" }
  | { kind: "set"; value: string | number }
  | undefined;

// A draft is storable when: empty (a clear), numeric for numeric fields, or a
// valid JSON object for the limits map. Anything else blocks the save rather
// than being dropped. `monthlyLimits` is a STRING field in the settings schema,
// so the JSON is only validated here and sent as the raw text.
function parseField(key: FieldKey, text: string): ParsedField {
  const trimmed = text.trim();
  if (trimmed === "") return { kind: "clear" };
  if (NUMERIC_KEYS.has(key)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? { kind: "set", value: parsed } : undefined;
  }
  if (key === "monthlyLimits") {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { kind: "set", value: trimmed };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return { kind: "set", value: trimmed };
}

function storedText(value: unknown): string {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function isOverridden(key: FieldKey, stored: unknown): boolean {
  const fallback = DEFAULT_VALUES[key];
  if (typeof stored === "number" && typeof fallback === "number") return stored !== fallback;
  return storedText(stored) !== storedText(fallback);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------- screen */

export function OmnirouteSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(omnirouteSettings);
  const callQuota = useRpc(quotaRpc);
  const callProviders = useRpc(providersRpc);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [clears, setClears] = useState<Set<string>>(() => new Set());
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(true);
  const [quotaMd, setQuotaMd] = useState<string | null>(null);
  const [quotaBusy, setQuotaBusy] = useState(false);
  const [quotaError, setQuotaError] = useState("");
  const [providers, setProviders] = useState<ProviderCatalogEntry[] | null>(null);
  const [provBusy, setProvBusy] = useState(false);
  const [provKind, setProvKind] = useState<"search" | "fetch" | null>(null);
  const [provError, setProvError] = useState("");

  const ready = settings.status === "ready";
  const values = ready ? settings.values : defaultValues();
  const saving = settings.saving;
  const writable = ready;

  const checkQuota = async (): Promise<void> => {
    setQuotaBusy(true);
    setQuotaError("");
    setQuotaMd(null);
    try {
      const data = await callQuota({});
      setQuotaMd(data.report);
    } catch (error) {
      setQuotaError(messageOf(error));
    } finally {
      setQuotaBusy(false);
    }
  };

  const fetchProviders = async (kind: "search" | "fetch"): Promise<void> => {
    setProvBusy(true);
    setProvError("");
    setProviders(null);
    setProvKind(kind);
    try {
      const data = await callProviders({});
      setProviders(data.catalog.filter((provider) => provider.kind === kind));
      // A degraded catalog (public /api/v1/search only, no manage-scoped key)
      // still renders — say why caps/status are blank rather than failing the
      // button with a raw 401.
      setProvError(data.warning || "");
    } catch (error) {
      setProvError(messageOf(error));
    } finally {
      setProvBusy(false);
    }
  };

  const dirty = Object.keys(drafts).length > 0 || clears.size > 0;
  const invalid = Object.entries(drafts).some(
    ([key, text]) => parseField(key as FieldKey, text) === undefined,
  );
  const blocked = !writable || !dirty || invalid || saving;

  const edit = (key: FieldKey, text: string): void => {
    setFailed(false);
    setClears((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
    setDrafts((previous) => {
      const next = { ...previous };
      if (text === "") delete next[key];
      else next[key] = text;
      return next;
    });
  };

  const resetField = (key: FieldKey): void => {
    setFailed(false);
    setDrafts((previous) => {
      const next = { ...previous };
      delete next[key];
      return next;
    });
    setClears((previous) => {
      const next = new Set(previous);
      next.add(key);
      return next;
    });
  };

  const discard = (): void => {
    setDrafts({});
    setClears(new Set());
    setFailed(false);
  };

  const save = async (): Promise<void> => {
    if (settings.status !== "ready") return;
    const next: OmnirouteValues = { ...settings.values };
    const target = next as Record<string, unknown>;
    for (const key of clears) {
      target[key] = DEFAULT_VALUES[key as FieldKey];
    }
    for (const [key, text] of Object.entries(drafts)) {
      const write = parseField(key as FieldKey, text);
      if (write === undefined || write.kind === "clear") continue;
      target[key] = write.value;
    }
    if (!dirty) {
      setDrafts({});
      setClears(new Set());
      return;
    }
    setFailed(false);
    const ok = await settings.save(next, settings.revision);
    if (ok) {
      setDrafts({});
      setClears(new Set());
    } else {
      setFailed(true);
    }
  };

  const fieldState = (
    key: FieldKey,
  ): { text: string; placeholder?: string; invalid: boolean } => {
    if (key in drafts) {
      const write = parseField(key, drafts[key]);
      return { text: drafts[key], invalid: write === undefined };
    }
    if (clears.has(key)) return { text: "", invalid: false };
    const stored = storedText(values[key]);
    // A stored secret is write-only here: render the field empty, never echo
    // the credential, and treat a blank draft as "keep the stored value".
    if (SECRET_KEYS.has(key) && stored !== "") {
      return { text: "", placeholder: COPY.secretPlaceholder, invalid: false };
    }
    return { text: stored, invalid: false };
  };

  const cardStyle = {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.border,
    borderRadius: 10,
    borderWidth: 1,
    padding: layout.compact ? 10 : 12,
  } as const;

  const readOnlyMessage =
    settings.status === "loading"
      ? COPY.loading
      : settings.status === "error"
        ? settings.error
        : settings.status === "invalid"
          ? COPY.invalidStored + settings.error
          : null;

  return (
    <View style={cardStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={{ alignItems: "center", flexDirection: "row", gap: 8 }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {CARD_TITLE}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{CARD_DESC}</Text>
        </View>
        {dirty ? <Badge label={COPY.unsaved} theme={theme} /> : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {open ? "▾" : "▸"}
        </Text>
      </Pressable>

      {!open ? null : (
        <View style={{ paddingTop: 10 }}>
          {readOnlyMessage === null ? null : (
            <Text
              style={{
                color:
                  settings.status === "invalid" || settings.status === "error"
                    ? theme.colors.statusDanger
                    : theme.colors.foregroundMuted,
                fontSize: 12,
                marginBottom: 8,
              }}
            >
              {readOnlyMessage}
            </Text>
          )}

          {!ready
            ? null
            : GROUPS.map((group) => (
                <View key={group.label} style={{ marginBottom: 10 }}>
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                      letterSpacing: 0.4,
                      marginBottom: 4,
                      textTransform: "uppercase",
                    }}
                  >
                    {group.label}
                  </Text>
                  {group.fields.map((spec) => {
                    const state = fieldState(spec.key);
                    const overridden = isOverridden(spec.key, values[spec.key]);
                    return (
                      <View key={spec.key} style={{ marginBottom: 8 }}>
                        <View
                          style={{
                            alignItems: "baseline",
                            flexDirection: "row",
                            flexWrap: "wrap",
                            gap: 8,
                          }}
                        >
                          <Text
                            style={{
                              color: theme.colors.foreground,
                              fontSize: 12,
                              fontWeight: "500",
                            }}
                          >
                            {spec.label}
                          </Text>
                          {overridden ? <Badge label={COPY.overridden} theme={theme} /> : null}
                          {overridden ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityState={{ disabled: !writable || saving }}
                              disabled={!writable || saving}
                              onPress={() => resetField(spec.key)}
                            >
                              <Text
                                style={{
                                  color: theme.colors.accent,
                                  fontSize: 11,
                                  opacity: !writable || saving ? 0.5 : 1,
                                  textDecorationLine: "underline",
                                }}
                              >
                                {COPY.reset}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                        <TextInput
                          accessibilityLabel={spec.label}
                          autoCapitalize="none"
                          autoComplete="off"
                          autoCorrect={false}
                          editable={writable && !saving}
                          keyboardType={spec.numeric ? "numeric" : "default"}
                          onChangeText={(text) => edit(spec.key, text)}
                          placeholder={state.placeholder ?? ""}
                          placeholderTextColor={theme.colors.foregroundMuted}
                          secureTextEntry={spec.secret === true}
                          style={{
                            backgroundColor: theme.colors.surface0,
                            borderColor: state.invalid ? theme.colors.statusDanger : theme.colors.border,
                            borderRadius: 6,
                            borderWidth: 1,
                            color: theme.colors.foreground,
                            fontSize: 12,
                            marginTop: 3,
                            paddingHorizontal: 8,
                            paddingVertical: 5,
                            width: "100%",
                          }}
                          value={state.text}
                        />
                        <Text
                          style={{
                            color: state.invalid
                              ? theme.colors.statusDanger
                              : theme.colors.foregroundMuted,
                            fontSize: 11,
                            marginTop: 2,
                          }}
                        >
                          {state.invalid ? COPY.invalid : spec.hint}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ))}

          <View
            style={{
              borderColor: theme.colors.border,
              borderTopWidth: 1,
              marginBottom: 10,
              marginTop: 12,
              paddingTop: 8,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 6 }}>
              <CardButton
                disabled={quotaBusy}
                label={quotaBusy ? COPY.checking : COPY.checkQuota}
                onPress={() => {
                  void checkQuota();
                }}
                theme={theme}
              />
              <CardButton
                disabled={provBusy}
                label={provBusy && provKind === "search" ? COPY.loadingList : COPY.listSearch}
                onPress={() => {
                  void fetchProviders("search");
                }}
                theme={theme}
              />
              <CardButton
                disabled={provBusy}
                label={provBusy && provKind === "fetch" ? COPY.loadingList : COPY.listFetch}
                onPress={() => {
                  void fetchProviders("fetch");
                }}
                theme={theme}
              />
            </View>

            {quotaError !== "" ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, marginTop: 6 }}>
                {quotaError}
              </Text>
            ) : null}
            {quotaMd !== null ? <ReportMarkdown markdown={quotaMd} theme={theme} /> : null}
            {provError !== "" ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12, marginTop: 6 }}>
                {provError}
              </Text>
            ) : null}
            {providers !== null ? <ProviderTable providers={providers} theme={theme} /> : null}
          </View>

          {ready ? (
            <View
              style={{
                alignItems: "center",
                borderColor: theme.colors.border,
                borderTopWidth: 1,
                flexDirection: "row",
                gap: 8,
                paddingTop: 6,
              }}
            >
              {failed ? (
                <Text
                  style={{
                    color: theme.colors.statusDanger,
                    flexShrink: 1,
                    fontSize: 12,
                    marginRight: "auto",
                  }}
                >
                  {COPY.saveFailed}
                </Text>
              ) : null}
              <View style={{ flex: 1 }} />
              <GhostButton
                disabled={!dirty || saving}
                label={COPY.discard}
                onPress={discard}
                theme={theme}
              />
              <GhostButton
                disabled={blocked}
                label={saving ? COPY.saving : COPY.save}
                onPress={() => {
                  void save();
                }}
                primary
                theme={theme}
              />
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
