import type { PluginClientContext, PluginSidebarItemProps } from '@getpaseo/plugin/client'
import { SidebarRow } from '@getpaseo/plugin/client/ui'
import { SshScreen } from './client/SshScreen'
import { SshSettingsScreen } from './client/SettingsScreen'
import { hostsImportRpc } from './shared/contracts'

const SCREEN_ID = 'ssh'

function SshSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Terminal"
      label="SSH"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
    />
  )
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: SCREEN_ID, title: 'SSH', Component: SshScreen })
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: 'SSH', Component: SshSidebarItem })
  client.addSettingsScreen({ id: 'settings', title: 'SSH', icon: 'Settings', Component: SshSettingsScreen })

  client.addCommandCenterItem({
    id: 'ssh-open',
    title: 'Open SSH',
    icon: 'Terminal',
    keywords: ['ssh', 'remote', 'server', 'terminal', 'sftp', 'tunnel'],
    context: 'global',
    onSelect({ openScreen }) {
      openScreen({ screenId: SCREEN_ID })
    },
  })

  client.addCommandCenterItem({
    id: 'ssh-import',
    title: 'Import SSH hosts from ~/.ssh/config',
    icon: 'FileInput',
    keywords: ['ssh', 'import', 'config'],
    context: 'global',
    async onSelect({ rpc, openScreen }) {
      try {
        await rpc(hostsImportRpc, {})
      } finally {
        openScreen({ screenId: SCREEN_ID, params: { tab: 'hosts' } })
      }
    },
  })

  return () => {}
}
