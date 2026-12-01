/** The SSH screen: six tabs over one daemon-side host store and engine. */

import type { PluginScreenProps } from '@getpaseo/plugin/client'
import { ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import { useSshApi } from './api'
import { ClusterTab } from './tabs/ClusterTab'
import { HostsTab } from './tabs/HostsTab'
import { KeysTab } from './tabs/KeysTab'
import { TerminalTab } from './tabs/TerminalTab'
import { TransferTab } from './tabs/TransferTab'
import { TunnelsTab } from './tabs/TunnelsTab'

type TabId = 'hosts' | 'keys' | 'terminal' | 'transfer' | 'tunnels' | 'cluster'

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'hosts', label: 'Hosts' },
  { id: 'keys', label: 'Keys' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'transfer', label: 'Transfer' },
  { id: 'tunnels', label: 'Tunnels' },
  { id: 'cluster', label: 'Cluster' },
]

function isTab(value: string | undefined): value is TabId {
  return TABS.some(tab => tab.id === value)
}

export function SshScreen({ theme, layout, params, host }: PluginScreenProps) {
  const api = useSshApi()
  const initialTab: TabId = isTab(params.tab) ? params.tab : 'hosts'
  const [active, setActive] = useState<TabId>(initialTab)
  const [visited, setVisited] = useState<Set<TabId>>(() => new Set([initialTab]))
  const [terminalAlias, setTerminalAlias] = useState<string | undefined>(params.alias)

  useEffect(() => {
    if (isTab(params.tab)) {
      setActive(params.tab)
      setVisited(previous => previous.has(params.tab as TabId) ? previous : new Set(previous).add(params.tab as TabId))
    }
    if (params.alias !== undefined && params.alias !== '') setTerminalAlias(params.alias)
  }, [params.tab, params.alias])

  useEffect(() => {
    setVisited(previous => previous.has(active) ? previous : new Set(previous).add(active))
  }, [active])

  const pane = (id: TabId): { flex: number; display: 'flex' | 'none' } => ({
    flex: 1,
    display: active === id ? 'flex' : 'none',
  })

  const tabBar = useMemo(() => (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 6, paddingVertical: 2 }}>
      {TABS.map(tab => {
        const selected = active === tab.id
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => setActive(tab.id)}
            style={{
              paddingHorizontal: 12,
              paddingVertical: 7,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: selected ? theme.colors.accent : theme.colors.border,
              backgroundColor: selected ? theme.colors.accent : theme.colors.surface1,
            }}
          >
            <Text style={{ color: selected ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 13, fontWeight: '600' }}>{tab.label}</Text>
          </Pressable>
        )
      })}
    </ScrollView>
  ), [active, theme])

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0, padding: layout.compact ? 10 : 16, gap: 10 }}>
      {tabBar}
      <View style={{ flex: 1 }}>
        <View style={pane('hosts')}>
          {visited.has('hosts') && (
            <HostsTab
              theme={theme}
              compact={layout.compact}
              api={api}
              onConnect={alias => { setTerminalAlias(alias); setActive('terminal') }}
            />
          )}
        </View>
        <View style={pane('keys')}>{visited.has('keys') && <KeysTab theme={theme} api={api} />}</View>
        <View style={pane('terminal')}>
          {visited.has('terminal') && <TerminalTab theme={theme} api={api} presetAlias={terminalAlias} hostId={host.id} />}
        </View>
        <View style={pane('transfer')}>{visited.has('transfer') && <TransferTab theme={theme} api={api} />}</View>
        <View style={pane('tunnels')}>{visited.has('tunnels') && <TunnelsTab theme={theme} api={api} active={active === 'tunnels'} />}</View>
        <View style={pane('cluster')}>{visited.has('cluster') && <ClusterTab theme={theme} api={api} />}</View>
      </View>
    </View>
  )
}
