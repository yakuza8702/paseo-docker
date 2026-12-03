import type { PluginAgentPanelProps, PluginClientContext, PluginScreenProps, PluginSidebarItemProps, PluginSurfaceProps, PluginWorkspacePanelProps } from '@getpaseo/plugin/client'
import { useSettings, useTabState } from '@getpaseo/plugin/client'
import { Modal as HostModal, SidebarRow } from '@getpaseo/plugin/client/ui'

import { useRef, useState } from 'react'
import { Modal as RNModal, Platform, Pressable, View, useWindowDimensions } from 'react-native'
import { z } from 'zod'

import { DockerSurface } from './client/DockerScreen'
import { DockerDialogProvider } from './client/dialogs'
import type { DockerDialogController } from './client/dialogs'
import { DockerSettingsScreen } from './client/SettingsScreen'
import { messages } from './client/messages'
import { EMPTY_DOCKER_VALUES, dockerSettings } from './shared/settings'
import { Icon } from './client/ui'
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

function FloatingDockerWindow({ open, onClose, theme, layout, host, initial, onPersist, controllerRef }: {
  open: boolean
  onClose(): void
  theme: Theme
  layout: { compact: boolean }
  host: { id: string }
  initial: PanelState
  onPersist(state: PanelState): void
  controllerRef: { current: DockerDialogController | null }
}) {
  const { width, height } = useWindowDimensions()
  const margin = Math.max(12, Math.min(32, Math.round(height * 0.03)))
  const frameWidth = Math.min(1180, Math.max(0, width - margin * 2))
  const frameHeight = Math.min(820, Math.max(0, height - margin * 2))
  const requestClose = (): void => {
    if (controllerRef.current?.closeTop() === true) return
    onClose()
  }

  return (
    <RNModal
      visible={open}
      transparent
      animationType="none"
      onRequestClose={requestClose}
      {...(Platform.OS === 'web' ? {} : { statusBarTranslucent: true, presentationStyle: 'overFullScreen' as const })}
    >
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close Docker"
          onPress={requestClose}
          style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
        />
        <View pointerEvents="box-none" style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: margin }}>
          <View
            style={{
              width: frameWidth,
              height: frameHeight,
              maxWidth: 1180,
              maxHeight: 820,
              borderWidth: 0,
              borderRadius: 16,
              backgroundColor: theme.colors.surface0,
              overflow: 'hidden',
              shadowColor: '#000000',
              shadowOpacity: 0.35,
              shadowRadius: 24,
              shadowOffset: { width: 0, height: 12 },
              elevation: 16,
            }}
          >
            {open ? (
              <DockerDialogProvider floating controllerRef={controllerRef}>
                <Surface theme={theme} layout={layout} host={host} floating onClose={requestClose} initial={initial} onPersist={onPersist} />
              </DockerDialogProvider>
            ) : null}
          </View>
        </View>
      </View>
    </RNModal>
  )
}

function Surface({ theme, layout, host, agentId, workspaceId, floating, onClose, initial, onPersist }: {
  theme: Theme
  layout: { compact: boolean }
  host: { id: string }
  agentId?: string
  workspaceId?: string
  floating?: boolean
  onClose?(): void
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
      floating={floating}
      onClose={onClose}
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
  return <DockerSettingsScreen theme={props.theme} compact={props.layout.compact} />
}

export default function contribute(client: PluginClientContext) {
  function DockerSidebarItem({ theme, layout, host, currentScreen }: PluginSidebarItemProps) {
    /*
     * On wide layouts the global entry opens a public RN Modal carrier with DSH
     * geometry (max 1180x820) and an in-frame dialog layer, because the host SDK
     * Modal caps desktop width at 520. Compact layouts keep the host's sheet,
     * where safe areas, gestures and nested host modals are already correct.
     * The Explorer panel below remains the docked route, and the screen
     * registration keeps deep links working.
     */
    const [open, setOpen] = useState(false)
    const [session, setSession] = useState<PanelState>({ target: '', segment: 'containers' })
    const dialogController = useRef<DockerDialogController | null>(null)
    const floating = !layout.compact
    return (
      <>
        <SidebarRow
          icon="Container"
          label="Docker"
          active={open || currentScreen?.screenId === SCREEN_ID}
          onPress={() => { setOpen(true) }}
        />
        {floating ? (
          <FloatingDockerWindow
            open={open}
            onClose={() => { setOpen(false) }}
            theme={theme}
            layout={layout}
            host={host}
            initial={session}
            onPersist={setSession}
            controllerRef={dialogController}
          />
        ) : (
          <HostModal
            open={open}
            onOpenChange={setOpen}
            title="Docker containers"
            icon={<Icon name="Container" size={18} color={theme.colors.accent} />}
          >
            <HostModal.Content
              scrollable={false}
              style={{ flex: 1, minHeight: 0 }}
              contentContainerStyle={{ padding: 0, gap: 0 }}
            >
              {open ? (
                <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
                  <Surface theme={theme} layout={layout} host={host} initial={session} onPersist={setSession} />
                </View>
              ) : null}
            </HostModal.Content>
          </HostModal>
        )}
      </>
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
