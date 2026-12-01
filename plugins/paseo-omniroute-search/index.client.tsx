/**
 * OmniRoute Web Search — Paseo plugin (client half).
 *
 * The DSH card registered a settings tab plus a Plugins-page row Configure
 * view. Paseo's equivalent is a settings screen on the plugin's row under
 * Settings → Plugins; this registers exactly that one screen. No panel,
 * sidebar item, command or slash command is added.
 */

import type { PluginClientContext } from "@getpaseo/plugin/client";

import { OmnirouteSettingsScreen } from "./client/SettingsScreen";

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: "settings",
    title: "OmniRoute Web Search",
    icon: "Search",
    Component: OmnirouteSettingsScreen,
  });
  return () => {};
}
