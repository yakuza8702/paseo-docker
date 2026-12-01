import type { PluginAgentPanelProps, PluginClientContext, PluginPopoverProps, PluginScreenProps, PluginSidebarItemProps, PluginSurfaceProps, PluginWorkspacePanelProps, WorkspaceRef } from '@getpaseo/plugin/client'
import { useSettings, useTabState, useWorkspace, useWorkspaces } from '@getpaseo/plugin/client'
import { SidebarRow } from '@getpaseo/plugin/client/ui'

import { Pressable, Text, View } from 'react-native'
import { z } from 'zod'

import { DockerSurface } from './client/DockerScreen'
import { DockerSettingsScreen } from './client/SettingsScreen'
import { messages } from './client/messages'
import { EMPTY_DOCKER_VALUES, dockerSettings } from './shared/settings'
import type { Theme } from './client/ui'

const PANEL_ID = 'docker'
const SCREEN_ID = 'docker'

const panelStateSchema = z.object({
  target: z.string().default(''),
  segment: z.enum(['overview', 'containers', 'images', 'compose', 'networks', 'volumes', 'disk']).default('containers'),
})

type PanelState = z.infer<typeof panelStateSchema>

function valuesOf(state: { status: string; values?: Partial<typeof EMPTY_DOCKER_VALUES> }): typeof EMPTY_DOCKER_VALUES {
  return state.status === 'ready' && state.values !== undefined ? { ...EMPTY_DOCKER_VALUES, ...state.values } : EMPTY_DOCKER_VALUES
}

function Surface({ theme, layout, host, agentId, workspaceId, initial, onPersist }: {
  theme: Theme
  layout: { compact: boolean }
  host: { id: string }
  agentId?: string
  workspaceId?: string
  initial?: PanelState
  onPersist?(state: PanelState): void
}) {
  const settings = useSettings(dockerSettings)
  const values = valuesOf(settings)
  return (
    <DockerSurface
      theme={theme}
      compact={layout.compact}
      hostId={host.id}
      agentId={agentId}
      workspaceId={workspaceId}
      allowMutations={values.allowMutations}
      allowExec={values.allowExec}
      dockerBin={values.dockerBin}
      execTimeoutSec={values.execTimeoutSec}
      pollIntervalSec={values.pollIntervalSec}
      logTailDefault={values.logTailDefault}
      initial={initial}
      onPersist={onPersist}
    />
  )
}

function DockerPanel(props: PluginWorkspacePanelProps) {
  const defaultState: PanelState = { target: '', segment: 'containers' }
  const [state, setState] = useTabState(props.tab, panelStateSchema, defaultState)
  return (
    <Surface
      theme={props.theme}
      layout={props.layout}
      host={props.host}
      workspaceId={props.workspaceId}
      initial={state}
      onPersist={setState}
    />
  )
}

function DockerScreen(props: PluginScreenProps) {
  return <Surface theme={props.theme} layout={props.layout} host={props.host} />
}

function DockerAgentPanel(props: PluginAgentPanelProps) {
  return (
    <Surface
      theme={props.theme}
      layout={props.layout}
      host={props.host}
      agentId={props.params.agentId}
      workspaceId={props.workspaceId}
    />
  )
}

function DockerSettings(props: PluginSurfaceProps) {
  return <DockerSettingsScreen theme={props.theme} />
}

export default function contribute(client: PluginClientContext) {
  const openPanel = (workspaceId: string): void => {
    // `location` is supported by the panel/command open variants; the SDK type
    // for the client context predates the field, so pass it explicitly.
    client.openPanel(PANEL_ID, { workspaceId, location: 'explorer' } as unknown as { workspaceId: string })
  }

  function WorkspaceChoice({ workspace, onPick, theme }: { workspace: WorkspaceRef; onPick(): void; theme: { colors: { foreground: string } } }) {
    const name = useWorkspace(workspace.id, snapshot => snapshot.name)
    return (
      <Pressable accessibilityRole="button" onPress={onPick} style={{ paddingHorizontal: 12, paddingVertical: 9 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{name ?? workspace.id}</Text>
      </Pressable>
    )
  }

  function WorkspaceChooser({ close, theme }: PluginPopoverProps) {
    const workspaces = useWorkspaces()
    return (
      <View style={{ minWidth: 220, paddingVertical: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, paddingHorizontal: 12, paddingBottom: 4 }}>Open Docker on…</Text>
        {workspaces.map(workspace => (
          <WorkspaceChoice key={workspace.id} workspace={workspace} theme={theme} onPick={() => { openPanel(workspace.id); close() }} />
        ))}
      </View>
    )
  }

  function DockerSidebarItem({ currentScreen, openScreen, openPopover }: PluginSidebarItemProps) {
    const workspaces = useWorkspaces()
    return (
      <SidebarRow
        icon="Container"
        label="Docker"
        active={currentScreen?.screenId === SCREEN_ID}
        onPress={() => {
          if (workspaces.length === 1) openPanel(workspaces[0]!.id)
          else if (workspaces.length > 1) openPopover(WorkspaceChooser)
          else openScreen({ screenId: SCREEN_ID })
        }}
      />
    )
  }

  client.addWorkspacePanel({
    id: PANEL_ID,
    title: messages.message('title'),
    icon: 'Container',
    locations: ['explorer'],
    Component: DockerPanel,
  })
  client.addScreen({ id: SCREEN_ID, title: messages.message('title'), Component: DockerScreen })
  client.addAgentPanel({ id: 'docker-agent', title: messages.message('title'), icon: 'Container', Component: DockerAgentPanel })
  client.addSidebarHeaderItem({ id: SCREEN_ID, title: messages.message('sidebar'), Component: DockerSidebarItem })
  client.addSettingsScreen({ id: 'settings', title: messages.message('settings'), icon: 'Settings', Component: DockerSettings })

  client.addCommandCenterItem({
    id: 'docker-open',
    title: messages.message('open'),
    icon: 'Container',
    keywords: ['docker', 'container', 'compose', 'image', 'volume', 'network', 'disk', 'logs'],
    context: 'workspace',
    onSelect({ openPanel: openWorkspacePanel }) {
      openWorkspacePanel(PANEL_ID)
    },
  })

  return () => {}
}
