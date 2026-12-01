import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";

import { ConnectorScreen } from "./client/ConnectorScreen";
import { completeOAuthFromUrl } from "./client/oauthCallback";

const SCREEN_ID = "connector";

function ConnectorSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Plug"
      label="Connector"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  // A provider redirect that landed on the app (rather than on the plugin's own
  // listener) is finished here, so a single-domain proxy needs no path rule.
  void completeOAuthFromUrl(client);

  client.addScreen({ id: SCREEN_ID, title: "Connector", Component: ConnectorScreen });
  // Header item = the sidebar row, the same slot the DSH client bundle used.
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: "Connector", Component: ConnectorSidebarItem });
  return () => {};
}
