/** The Docker surface: containers, compose, images, networks, volumes, disk, overview. */

import { usePaseo, useRpc, useSubscription } from '@getpaseo/plugin/client'
import { copyText, ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useRef, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import type { LayoutChangeEvent } from 'react-native'

import { actionRpc, connectLocalRpc, eventsWatch } from '../shared/contracts'
import type { ContainerEvent, ContainerSummary, DockerTarget } from '../shared/types'
import { useAttention, useContainers, useDisk, useDockerConfig, useOverview } from './data'
import { ContainerDetailScreen } from './ContainerDetail'
import { DockerDialog } from './dialogs'
import { ImagesView } from './Images'
import { LogsView } from './Logs'
import { NetworksView, VolumesView } from './Resources'
import { Badge, Banner, Body, Btn, Card, Checkbox, ConfirmDialog, Empty, Icon, IconBtn, Input, Label, Row, Spinner } from './ui'
import type { Theme } from './ui'
import { errorMessage, healthTone, portsText, stampText, stateTone, timeText } from './format'

type Segment = 'overview' | 'containers' | 'images' | 'compose' | 'networks' | 'volumes' | 'disk'

export interface DockerSurfaceProps {
  theme: Theme
  compact: boolean
  agentId?: string
  workspaceId?: string
  hostId: string
  allowMutations: boolean
  allowExec: boolean
  dockerBin: string
  execTimeoutSec: number
  pollIntervalSec: number
  logTailDefault: number
  floating?: boolean
  onClose?(): void
  initial?: { target: string; segment: Segment }
  onPersist?: (state: { target: string; segment: Segment }) => void
}

interface ConfirmState {
  action: 'start' | 'stop' | 'restart' | 'remove'
  container: ContainerSummary
  target: string
}

const EVENT_LIMIT = 50
const CONTENT_INSET = 12
const GRID_GAP = 12
const GRID_MIN = 280

const VIEW_OPTIONS: { value: Segment; label: string }[] = [
  { value: 'containers', label: 'Containers' },
  { value: 'images', label: 'Image' },
  { value: 'compose', label: 'Compose' },
  { value: 'networks', label: 'Network' },
  { value: 'volumes', label: 'Volumes' },
  { value: 'disk', label: 'Disk' },
]

const STATE_OPTIONS: { value: 'all' | 'running' | 'stopped' | 'unhealthy'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'running', label: 'Running' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'unhealthy', label: 'Unhealthy' },
]

function targetHost(target: DockerTarget): string {
  return target.book !== undefined && target.book !== ''
    ? target.book
    : `${target.username ?? ''}@${target.host ?? ''}`
}

function targetLabel(target: DockerTarget): string {
  if (target.kind === 'local') return `${target.name} · local`
  return `${target.name} · ${targetHost(target)}`
}

function targetDescription(target: DockerTarget): string {
  if (target.kind === 'local') return 'The Docker CLI on the Paseo daemon machine'
  const port = target.port ?? 22
  return `SSH · ${targetHost(target)}${port === 22 ? '' : `:${String(port)}`}`
}

function ActivityFeed({ target, onReady, onError, onEnd, onEvent }: {
  target: string
  onReady(): void
  onError(message: string): void
  onEnd(reason: string): void
  onEvent(event: ContainerEvent): void
}) {
  useSubscription(eventsWatch, { ...(target === '' ? {} : { target }) }, event => {
    if (event.kind === 'ready') { onReady(); return }
    if (event.kind === 'error') { onError(event.message); return }
    if (event.kind === 'end') { onEnd(event.reason); return }
    if (event.kind === 'event') onEvent(event.event as ContainerEvent)
  })
  return null
}

function Activity({ theme, target, onEvent }: { theme: Theme; target: string; onEvent(): void }) {
  const [events, setEvents] = useState<ContainerEvent[]>([])
  const [status, setStatus] = useState<'connecting' | 'live' | 'closed' | 'error'>('connecting')
  const [reason, setReason] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current) }, [])

  return (
    <Card theme={theme} style={{ paddingVertical: 9, paddingHorizontal: 12 }}>
      <ActivityFeed
        key={`${target}:${String(retry)}`}
        target={target}
        onReady={() => { setStatus('live'); setReason(null); if (retry > 0) onEvent() }}
        onError={message => { setStatus('error'); setReason(message) }}
        onEnd={value => { setStatus('closed'); setReason(`Event stream closed (${value}) · click Reconnect`) }}
        onEvent={event => {
          setEvents(previous => [...previous, event].slice(-EVENT_LIMIT))
          if (timer.current !== null) clearTimeout(timer.current)
          timer.current = setTimeout(() => { onEvent() }, 500)
        }}
      />
      <Row gap={10}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: status === 'live' ? theme.colors.statusSuccess : status === 'error' ? theme.colors.statusDanger : theme.colors.statusWarning }} />
        <Label theme={theme}>Activity</Label>
        <Badge theme={theme} text={status === 'live' ? 'Receiving live' : status === 'connecting' ? 'Connecting…' : status === 'closed' ? 'Closed' : 'Error'} tone={status === 'live' ? 'good' : status === 'error' ? 'bad' : 'warn'} />
        <View style={{ flex: 1 }} />
        {status === 'closed' || status === 'error' ? <Btn theme={theme} label="Reconnect" compact onPress={() => { setStatus('connecting'); setReason(null); setRetry(value => value + 1) }} /> : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{events.length === 0 ? 'No events yet' : `${String(events.length)} events`}</Text>
      </Row>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {events.length === 0 ? 'No events yet (container start / die / health actions show up here)' : events.slice(-3).map(event => `${timeText(event.time)} ${event.action}${event.exitCode === null ? '' : `(${String(event.exitCode)})`} ${event.name}`).join('  ·  ')}
        {reason === null ? '' : `  ·  ${reason}`}
      </Text>
    </Card>
  )
}

function FieldRow({ theme, name, value }: { theme: Theme; name: string; value: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 52 }}>{name}</Text>
      <Text selectable numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: 'monospace', flex: 1, minWidth: 0 }}>{value === '' ? '—' : value}</Text>
    </View>
  )
}

function HeaderIcon({ theme, icon, label, onPress }: { theme: Theme; icon: string; label: string; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({ padding: 6, borderRadius: 8, opacity: pressed ? 0.6 : 1 })}
    >
      <Icon name={icon} size={17} color={theme.colors.foreground} />
    </Pressable>
  )
}

function ContainerCard({ theme, container, allowMutations, onOpen, onLogs, onStats, onTerminal, onAction, busy }: {
  theme: Theme
  container: ContainerSummary
  allowMutations: boolean
  onOpen(): void
  onLogs(): void
  onStats(): void
  onTerminal?(): void
  onAction(action: 'start' | 'stop' | 'restart' | 'remove'): void
  busy: boolean
}) {
  const running = container.state === 'running'
  return (
    <Card theme={theme} style={{ padding: 0, gap: 0, flexGrow: 1, borderRadius: 12 }}>
      <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={`Open ${container.name}`} style={{ paddingHorizontal: 12, paddingTop: 10, paddingBottom: 5 }}>
        <Row wrap gap={7}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: '600', fontFamily: 'monospace', flexShrink: 1, minWidth: 0 }}>{container.name}</Text>
          <View style={{ flex: 1 }} />
          <Badge theme={theme} text={running ? 'Running' : container.state === 'exited' ? 'Stopped' : container.state} tone={stateTone(container.state)} />
          {container.health === null ? null : <Badge theme={theme} text={container.health} tone={healthTone(container.health)} />}
        </Row>
      </Pressable>
      <View style={{ paddingHorizontal: 12, paddingBottom: 8, gap: 3 }}>
        <FieldRow theme={theme} name="Image" value={container.image} />
        <FieldRow theme={theme} name="ID" value={container.shortId} />
        <FieldRow theme={theme} name="Ports" value={container.ports.length === 0 ? 'No port mappings' : portsText(container.ports, container.networks)} />
        <FieldRow theme={theme} name="Created" value={container.createdAt === null ? container.runningFor : stampText(container.createdAt)} />
        {container.composeProject === null ? null : <FieldRow theme={theme} name="compose" value={`${container.composeProject}/${container.composeService ?? '?'}`} />}
      </View>
      <Row gap={6} style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingHorizontal: 10, paddingVertical: 7, marginTop: 'auto' }}>
        {onTerminal === undefined ? null : <IconBtn theme={theme} icon="Terminal" label="Open a terminal" onPress={onTerminal} />}
        <IconBtn theme={theme} icon="FileText" label="Open logs" onPress={onLogs} />
        <IconBtn theme={theme} icon="Activity" label="Resource usage" onPress={onStats} />
        <View style={{ width: 1, height: 22, backgroundColor: theme.colors.border, marginHorizontal: 2 }} />
        {running
          ? <IconBtn theme={theme} icon="Square" label="Stop" disabled={!allowMutations || busy} onPress={() => onAction('stop')} />
          : <IconBtn theme={theme} icon="Play" label="Start" disabled={!allowMutations || busy} onPress={() => onAction('start')} />}
        <IconBtn theme={theme} icon="RotateCcw" label="Restart" disabled={!allowMutations || busy} onPress={() => onAction('restart')} />
        <IconBtn theme={theme} icon="Trash2" label="Remove" danger disabled={!allowMutations || busy} onPress={() => onAction('remove')} />
      </Row>
    </Card>
  )
}

function TargetButton({ theme, label, open, onPress }: { theme: Theme; label: string; open: boolean; onPress(): void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Docker target: ${label}`}
      accessibilityState={{ expanded: open }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 7,
        minWidth: 96,
        maxWidth: 260,
        flexShrink: 1,
        borderWidth: 1,
        borderColor: open ? theme.colors.accent : theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 6,
        backgroundColor: theme.colors.surface2,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      <Icon name="Server" size={13} color={theme.colors.foregroundMuted} />
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: '600', flexShrink: 1, minWidth: 0 }}>{label}</Text>
      <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
    </Pressable>
  )
}

/** A host-owned dialog (a sheet on compact layouts), so it can never be clipped by a scrolling panel. */
function TargetPicker({ theme, open, targets, current, connecting, onClose, onPick, onConnectLocal }: {
  theme: Theme
  open: boolean
  targets: DockerTarget[]
  current: string
  connecting: boolean
  onClose(): void
  onPick(name: string): void
  onConnectLocal(): void
}) {
  return (
    <DockerDialog theme={theme} open={open} title="Docker target" onClose={onClose}>
      <View style={{ gap: 8 }}>
        {targets.length === 0 ? (
            <Empty
              theme={theme}
              text="No Docker targets are configured yet."
              action={<Btn theme={theme} label={connecting ? 'Connecting…' : 'Connect local'} variant="primary" icon="Plus" disabled={connecting} onPress={onConnectLocal} />}
            />
          ) : targets.map(target => {
            const selected = target.name === current
            return (
              <Pressable
                key={target.name}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                accessibilityLabel={`Use target ${target.name}`}
                onPress={() => onPick(target.name)}
                style={({ pressed }) => ({
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 10,
                  paddingHorizontal: 11,
                  paddingVertical: 9,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  borderRadius: 10,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                  opacity: pressed ? 0.8 : 1,
                })}
              >
                <Icon name={target.kind === 'local' ? 'Laptop' : 'Server'} size={16} color={selected ? theme.colors.accent : theme.colors.foregroundMuted} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: '600' }}>{target.name}</Text>
                  <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{targetDescription(target)}</Text>
                </View>
                {selected ? <Icon name="Check" size={15} color={theme.colors.accent} /> : null}
              </Pressable>
            )
          })}
          {targets.length === 0 ? null : (
            <Btn
              theme={theme}
              label={connecting ? 'Connecting…' : 'Connect local Docker'}
              icon="Plus"
              compact
              disabled={connecting}
              onPress={onConnectLocal}
            />
          )}
      </View>
    </DockerDialog>
  )
}

/**
 * DSH's segmented control: a fixed 2px frame, short labels and horizontal scrolling
 * only when the labels truly exceed the measured content width.
 */
function ViewTabs<T extends string>({ theme, value, options, onChange, width }: {
  theme: Theme
  value: T
  options: readonly { value: T; label: string }[]
  onChange(value: T): void
  width?: number
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={[{ flexGrow: 0, flexShrink: 1 }, width === undefined ? null : { width }]}
      contentContainerStyle={{ flexGrow: 0 }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface2, padding: 2 }}>
        {options.map(option => {
          const selected = option.value === value
          return (
            <Pressable
              key={option.value}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => onChange(option.value)}
              style={{ paddingHorizontal: 11, paddingVertical: 5, borderRadius: 6, backgroundColor: selected ? theme.colors.accent : 'transparent' }}
            >
              <Text style={{ color: selected ? theme.colors.accentForeground : theme.colors.foregroundMuted, fontSize: 12, fontWeight: selected ? '600' : '500' }}>{option.label}</Text>
            </Pressable>
          )
        })}
      </View>
    </ScrollView>
  )
}

function ToolbarToggles({ theme, all, autoRefresh, showStopped, showAuto, onAll, onAuto }: {
  theme: Theme
  all: boolean
  autoRefresh: boolean
  showStopped: boolean
  showAuto: boolean
  onAll(value: boolean): void
  onAuto(value: boolean): void
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
      {showStopped ? <Checkbox theme={theme} checked={all} label="Include stopped" onPress={() => onAll(!all)} /> : null}
      {showAuto ? <Checkbox theme={theme} checked={autoRefresh} label="Auto refresh" onPress={() => onAuto(!autoRefresh)} /> : null}
    </View>
  )
}

function DiskView({ theme, target, generation }: { theme: Theme; target: string; generation: number }) {
  const disk = useDisk(target, generation)
  const rows = disk.data ?? []
  return (
    <View style={{ flex: 1, gap: 8 }}>
      <Card theme={theme}>
        <Row>
          <Label theme={theme}>Disk usage</Label>
          <View style={{ flex: 1 }} />
          <Btn theme={theme} label="Refresh" icon="RefreshCw" compact onPress={() => disk.reload()} />
        </Row>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>docker system df · read-only</Text>
        {disk.error === null ? null : <Banner theme={theme} tone="bad">{disk.error}</Banner>}
      </Card>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 6 }}>
        <Row style={{ paddingHorizontal: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>TYPE</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 60 }}>TOTAL</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 60 }}>ACTIVE</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 90 }}>SIZE</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 130 }}>RECLAIMABLE</Text>
        </Row>
        {rows.map(row => (
          <Card key={row.type} theme={theme} style={{ paddingVertical: 8 }}>
            <Row>
              <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>{row.type}</Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 11, width: 60 }}>{row.totalCount === null ? '—' : String(row.totalCount)}</Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 11, width: 60 }}>{row.activeCount === null ? '—' : String(row.activeCount)}</Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 11, width: 90 }}>{row.size || '—'}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 130 }}>{row.reclaimable || '—'}</Text>
            </Row>
          </Card>
        ))}
        {disk.loading && rows.length === 0 ? <Spinner theme={theme} /> : null}
        {!disk.loading && rows.length === 0 && disk.error === null ? <Empty theme={theme} text="No disk usage data." /> : null}
      </ScrollView>
    </View>
  )
}

export function DockerSurface(props: DockerSurfaceProps) {
  const { theme, compact, agentId, workspaceId, hostId, allowMutations, allowExec, dockerBin, execTimeoutSec, pollIntervalSec, logTailDefault, floating = false, onClose, initial, onPersist } = props
  const config = useDockerConfig()
  // The DinD profile pins the local CLI server-side. The Terminal action must
  // not honor a settings-supplied dockerBin there either.
  const terminalBin = config.data?.profile === 'dind' ? '/usr/bin/docker' : dockerBin
  const paseo = usePaseo()
  const [containerWidth, setContainerWidth] = useState(0)
  const [target, setTarget] = useState(initial?.target ?? '')
  const [segment, setSegment] = useState<Segment>(initial?.segment ?? 'containers')
  const [all, setAll] = useState(false)
  const [stateFilter, setStateFilter] = useState<'all' | 'running' | 'stopped' | 'unhealthy'>('all')
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [query, setQuery] = useState('')
  const [targetPickerOpen, setTargetPickerOpen] = useState(false)
  const [connectingLocal, setConnectingLocal] = useState(false)
  const [generation, setGeneration] = useState(0)
  const [selected, setSelected] = useState<ContainerSummary | null>(null)
  const [detailTab, setDetailTab] = useState<'overview' | 'logs' | 'stats'>('overview')
  const [merging, setMerging] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [merged, setMerged] = useState(false)
  const [composeProject, setComposeProject] = useState<string | null>(null)
  const [composeLogs, setComposeLogs] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const runAction = useRpc(actionRpc)
  const connectLocal = useRpc(connectLocalRpc)

  const targets: DockerTarget[] = (config.data?.targets ?? []) as DockerTarget[]
  const hasTargets = targets.length > 0
  const dind = config.data?.profile === 'dind'
  const defaultTarget = (dind ? targets.find(entry => entry.kind === 'local') : undefined) ?? targets[0]
  const currentTarget = targets.find(entry => entry.name === target) ?? defaultTarget
  const remoteReadOnly = dind && currentTarget?.kind === 'ssh'
  const canMutate = !remoteReadOnly && allowMutations && config.data?.grants?.allowMutations?.granted === true
  const canExec = !remoteReadOnly && allowExec && config.data?.grants?.allowExec?.granted === true
  const accessLabel = remoteReadOnly ? 'read-only' : canMutate ? 'read / write' : allowMutations ? 'grant required' : 'read-only'
  const contentWidth = Math.max(0, containerWidth - CONTENT_INSET * 2)
  const narrow = compact || (containerWidth > 0 && containerWidth < 720)
  const columns = contentWidth >= GRID_MIN ? Math.max(1, Math.floor((contentWidth + GRID_GAP) / (GRID_MIN + GRID_GAP))) : 1
  const cardWidth = columns > 1 ? (contentWidth - GRID_GAP * (columns - 1)) / columns : 0
  const currentLabel = segment === 'overview'
    ? 'All targets'
    : currentTarget === undefined ? (hasTargets ? 'Choose target' : 'No targets') : targetLabel(currentTarget)
  const showSearch = segment === 'containers' || segment === 'compose'
  const showToggles = segment === 'containers' || segment === 'compose' || segment === 'overview'

  useEffect(() => {
    const next = currentTarget?.name ?? ''
    if (target !== next) setTarget(next)
  }, [currentTarget?.name, target])

  useEffect(() => {
    onPersist?.({ target, segment })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, segment])

  const interval = autoRefresh && segment === 'containers' ? pollIntervalSec * 1000 : 0
  const containers = useContainers(target, all, interval, generation)
  const attention = useAttention(target, interval, generation)
  const overviewData = useOverview(targets, segment === 'overview', generation, segment === 'overview' && autoRefresh ? pollIntervalSec * 1000 : 0)

  const list = (containers.data ?? []).filter(container => {
    const needle = query.trim().toLowerCase()
    if (needle !== '' && !container.name.toLowerCase().includes(needle) && !container.image.toLowerCase().includes(needle) && !container.shortId.includes(needle)) return false
    if (stateFilter === 'running' && container.state !== 'running') return false
    if (stateFilter === 'stopped' && container.state !== 'exited' && container.state !== 'dead') return false
    if (stateFilter === 'unhealthy' && container.health !== 'unhealthy') return false
    return true
  })

  const bump = (): void => setGeneration(value => value + 1)
  const setSegmentTab = (value: Segment): void => {
    setSegment(value)
    setMerging(false)
    setPicked([])
    setSelected(null)
    setComposeProject(null)
    setComposeLogs(false)
  }

  const chooseTarget = (name: string): void => {
    setTargetPickerOpen(false)
    if (name !== target) {
      setTarget(name)
      setSegmentTab('containers')
      bump()
    } else if (segment === 'overview') {
      setSegmentTab('containers')
    }
  }

  const connectLocalTarget = (): void => {
    setConnectingLocal(true)
    setError(null)
    connectLocal({}).then(() => config.reload()).catch(cause => setError(errorMessage(cause))).finally(() => setConnectingLocal(false))
  }

  const terminal = async (container: ContainerSummary): Promise<void> => {
    const command = `docker exec -it '${container.name}' sh`
    const targetInfo = targets.find(entry => entry.name === target)
    if (targetInfo !== undefined && targetInfo.kind === 'ssh') {
      try {
        await copyText(targetInfo.book !== '' ? `ssh ${targetInfo.book} ${command}` : `ssh ${targetInfo.username}@${targetInfo.host} ${command}`)
        setNotice('SSH interactive exec needs your terminal. The command was copied; paste it into a Paseo terminal.')
      } catch (cause) { setNotice(errorMessage(cause)) }
      return
    }
    if (workspaceId === undefined || workspaceId === '') {
      try { await copyText(command); setNotice('No workspace selected for a terminal tab. The exec command was copied.') }
      catch (cause) { setNotice(errorMessage(cause)) }
      return
    }
    try {
      // DinD ignores a saved context and uses the deployment DOCKER_HOST via
      // the built-in `default` context.
      const terminalArgs = config.data?.profile === 'dind'
        ? ['--context', 'default', 'exec', '-it', container.name, 'sh']
        : ['exec', '-it', container.name, 'sh']
      const created = await paseo.terminals.create({ workspaceId, name: `${container.name} · exec`, command: terminalBin, args: terminalArgs })
      paseo.terminals.ref({ kind: 'terminal', key: created.id, hostId, id: created.id }).focus()
    } catch (cause) { setNotice(errorMessage(cause)) }
  }

  const act = async (): Promise<void> => {
    if (confirm === null) return
    if (confirm.target !== target) {
      setConfirm(null)
      setError('The target changed while the confirmation was open. Nothing was run; reopen the action on the current target.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await runAction({ ...(target === '' ? {} : { target }), action: confirm.action, id: confirm.container.id })
      setConfirm(null)
      bump()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }

  const floatingHeader = floating ? (
    <View style={{ minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <Icon name="Container" size={17} color={theme.colors.accent} />
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: '600', flexShrink: 1, minWidth: 0 }}>Docker containers</Text>
      <View style={{ alignSelf: 'center' }}>
        <Badge theme={theme} text={accessLabel} tone="neutral" />
      </View>
      <View style={{ flex: 1 }} />
      <HeaderIcon theme={theme} icon="RefreshCw" label="Refresh Docker" onPress={bump} />
      <HeaderIcon theme={theme} icon="X" label="Close Docker" onPress={() => { onClose?.() }} />
    </View>
  ) : null

  if (selected !== null) {
    if (detailTab === 'logs') {
      return (
        <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
          {floatingHeader}
          <View style={{ flex: 1, minHeight: 0, padding: CONTENT_INSET }}>
            <LogsView theme={theme} sources={[{ target, id: selected.id, name: selected.name }]} title={`${selected.name} · logs`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => setSelected(null)} agentId={agentId} />
          </View>
        </View>
      )
    }
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        {floatingHeader}
        <View style={{ flex: 1, minHeight: 0, padding: CONTENT_INSET }}>
          <ContainerDetailScreen theme={theme} target={target} id={selected.id} name={selected.name} allowExec={canExec} remoteReadOnly={remoteReadOnly} execTimeoutSec={execTimeoutSec} pollIntervalSec={pollIntervalSec} logTailDefault={logTailDefault} agentId={agentId} initialTab={detailTab} onBack={() => { setSelected(null); setDetailTab('overview') }} />
        </View>
      </View>
    )
  }

  if (merged) {
    const sources = list.filter(item => picked.includes(item.id)).map(item => ({ target, id: item.id, name: item.name }))
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        {floatingHeader}
        <View style={{ flex: 1, minHeight: 0, padding: CONTENT_INSET }}>
          <LogsView theme={theme} sources={sources} title={`Merged logs · ${String(sources.length)} containers`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => { setMerged(false); setMerging(false); setPicked([]) }} agentId={agentId} />
        </View>
      </View>
    )
  }

  if (composeLogs && composeProject !== null) {
    const sources = list.filter(item => item.composeProject === composeProject).map(item => ({ target, id: item.id, name: item.composeService ?? item.name }))
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
        {floatingHeader}
        <View style={{ flex: 1, minHeight: 0, padding: CONTENT_INSET }}>
          <LogsView theme={theme} sources={sources} title={`${composeProject} · merged logs`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => setComposeLogs(false)} agentId={agentId} />
        </View>
      </View>
    )
  }

  const projects = [...new Set(list.map(item => item.composeProject).filter((value): value is string => value !== null))]

  const targetSelector = (
    <TargetButton
      theme={theme}
      label={currentLabel}
      open={targetPickerOpen}
      onPress={() => setTargetPickerOpen(true)}
    />
  )

  const overviewButton = (
    <Btn
      theme={theme}
      label="Overview"
      compact
      variant={segment === 'overview' ? 'primary' : 'secondary'}
      onPress={() => setSegmentTab(segment === 'overview' ? 'containers' : 'overview')}
    />
  )

  const aggregateButton = segment === 'containers' ? (
    <Btn
      theme={theme}
      label={merging ? 'Exit selection' : 'Aggregate selection'}
      compact
      variant={merging ? 'primary' : 'secondary'}
      onPress={() => { setMerging(value => !value); setPicked([]) }}
    />
  ) : null

  const searchInput = showSearch ? (
    <View style={{ flexGrow: 1, flexBasis: 180, minWidth: 140, minHeight: 0 }}>
      <Input theme={theme} value={query} onChangeText={setQuery} placeholder="Search name / image / ID" />
    </View>
  ) : null

  const stateTabs = segment === 'containers' ? (
    <ViewTabs theme={theme} value={stateFilter} options={STATE_OPTIONS} onChange={value => setStateFilter(value)} width={narrow && contentWidth > 0 ? contentWidth : undefined} />
  ) : null

  const toggles = showToggles ? (
    <ToolbarToggles
      theme={theme}
      all={all}
      autoRefresh={autoRefresh}
      showStopped={segment === 'containers' || segment === 'compose'}
      showAuto
      onAll={setAll}
      onAuto={setAutoRefresh}
    />
  ) : null

  const toolbarEnd = floating ? null : (
    <>
      <Badge theme={theme} text={accessLabel} tone="neutral" />
      <IconBtn theme={theme} icon="RefreshCw" label="Refresh Docker" onPress={bump} />
    </>
  )

  const compactToolbarEnd = floating ? null : <IconBtn theme={theme} icon="RefreshCw" label="Refresh Docker" onPress={bump} />

  return (
    <View
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
      onLayout={(event: LayoutChangeEvent) => { setContainerWidth(event.nativeEvent.layout.width) }}
    >
      {floatingHeader}
      <View style={{ paddingHorizontal: CONTENT_INSET, paddingTop: 10, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: theme.colors.border, gap: 8 }}>
        {narrow ? (
          <>
            <Row gap={8}>
              {targetSelector}
              {overviewButton}
              <View style={{ flex: 1, minWidth: 8 }} />
              {compactToolbarEnd}
            </Row>
            {floating ? null : (
              <Row gap={8}>
                <Badge theme={theme} text={accessLabel} tone="neutral" />
              </Row>
            )}
            <ViewTabs theme={theme} value={segment} options={VIEW_OPTIONS} onChange={value => setSegmentTab(value)} width={contentWidth > 0 ? contentWidth : undefined} />
            {segment === 'containers' ? (
              <Row wrap gap={8}>
                {aggregateButton}
                {searchInput}
              </Row>
            ) : showSearch ? searchInput : null}
            {stateTabs}
            {toggles}
          </>
        ) : (
          <Row wrap gap={8}>
            {targetSelector}
            {overviewButton}
            <ViewTabs theme={theme} value={segment} options={VIEW_OPTIONS} onChange={value => setSegmentTab(value)} />
            {aggregateButton}
            {searchInput}
            {stateTabs}
            {toggles}
            {toolbarEnd === null ? null : (
              <>
                <View style={{ flex: 1, minWidth: 8 }} />
                {toolbarEnd}
              </>
            )}
          </Row>
        )}
      </View>

      <View style={{ flex: 1, minHeight: 0 }}>
        {!hasTargets ? (
          <View style={{ paddingHorizontal: CONTENT_INSET, paddingTop: 10 }}>
            <Card theme={theme}>
              <Empty
                theme={theme}
                text="No Docker targets are configured yet."
                action={<Btn theme={theme} label={connectingLocal ? 'Connecting…' : 'Connect local'} variant="primary" icon="Plus" disabled={connectingLocal} onPress={connectLocalTarget} />}
              />
            </Card>
          </View>
        ) : null}

        {error === null ? null : <View style={{ paddingHorizontal: CONTENT_INSET, paddingTop: 8 }}><Banner theme={theme} tone="bad">{error}</Banner></View>}
        {notice === null ? null : <View style={{ paddingHorizontal: CONTENT_INSET, paddingTop: 8 }}><Banner theme={theme} tone="info">{notice}</Banner></View>}

        {hasTargets && segment === 'overview' ? (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: CONTENT_INSET, paddingTop: 10, paddingBottom: 18, gap: GRID_GAP }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: GRID_GAP }}>
              {overviewData.containers.map(group => {
                const data = group.data ?? []
                const running = data.filter(item => item.state === 'running').length
                const stopped = data.filter(item => item.state === 'exited' || item.state === 'dead').length
                const unhealthy = data.filter(item => item.health === 'unhealthy').length
                const width = cardWidth > 0 ? cardWidth : undefined
                return (
                  <View key={group.target} style={{ width, flexGrow: cardWidth > 0 ? 0 : 1, alignSelf: 'stretch' }}>
                    <Card theme={theme} style={{ flexGrow: 1, borderColor: group.ok ? theme.colors.border : theme.colors.statusDanger }}>
                      <Row wrap><Body theme={theme} mono>{group.target}</Body><Badge theme={theme} text={group.label} tone="neutral" /></Row>
                      {group.loading === true ? <Row><Spinner theme={theme} /><Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>reading…</Text></Row> : group.ok ? (
                        <Row wrap gap={6}>
                          <Badge theme={theme} text={`${String(running)} running`} tone="good" />
                          <Badge theme={theme} text={`${String(stopped)} stopped`} tone="neutral" />
                          <Badge theme={theme} text={`${String(unhealthy)} unhealthy`} tone={unhealthy === 0 ? 'neutral' : 'bad'} />
                        </Row>
                      ) : <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{group.error ?? 'unreachable'}</Text>}
                      <Btn theme={theme} label="Open target" compact onPress={() => { chooseTarget(group.target) }} />
                    </Card>
                  </View>
                )
              })}
            </View>
            <Card theme={theme}>
              <Label theme={theme}>Containers needing attention</Label>
              {(() => {
                const rows = overviewData.groups.flatMap(group => (group.data?.items ?? []).map(item => ({ ...item, target: group.target })))
                if (rows.length === 0) return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{overviewData.loading ? 'Reading…' : 'All good.'}</Text>
                return rows.map(item => (
                  <Pressable key={`${item.target}:${item.id}`} onPress={() => { setTarget(item.target); setSegment('containers'); setSelected({ id: item.id, name: item.name } as ContainerSummary) }}>
                    <Row gap={8}>
                      <Badge theme={theme} text={item.reasons.join(',')} tone="bad" />
                      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: 'monospace' }}>{item.name}</Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{item.target} · {item.status}</Text>
                    </Row>
                  </Pressable>
                ))
              })()}
            </Card>
          </ScrollView>
        ) : null}

        {hasTargets && segment === 'containers' ? (
          <View style={{ flex: 1, minHeight: 0 }}>
            <View style={{ paddingHorizontal: CONTENT_INSET, paddingTop: 10, gap: 8 }}>
              <Activity theme={theme} target={target} onEvent={bump} />
              {attention.data !== null && attention.data.length > 0 ? <Banner theme={theme} tone="warn" title={`${String(attention.data.length)} container(s) need attention`}>{attention.data.slice(0, 4).map(item => `${item.name}: ${item.reasons.join(', ')}`).join(' · ')}</Banner> : null}
              {containers.error === null ? null : <Banner theme={theme} tone="bad" title="Target unreachable">{containers.error}</Banner>}
              {merging ? (
                <Row wrap gap={6}>
                  <Badge theme={theme} text={`${String(picked.length)} selected · max 3`} tone="info" />
                  <Btn theme={theme} label="Merged logs" disabled={picked.length < 2} onPress={() => setMerged(true)} compact />
                  <Btn theme={theme} label="Clear" onPress={() => setPicked([])} compact />
                  <Btn theme={theme} label="All visible" onPress={() => setPicked(list.slice(0, 3).map(item => item.id))} compact />
                  <Btn theme={theme} label="Unhealthy" onPress={() => setPicked(list.filter(item => item.health === 'unhealthy').slice(0, 3).map(item => item.id))} compact />
                  <Btn theme={theme} label="Stopped" onPress={() => setPicked(list.filter(item => item.state === 'exited' || item.state === 'dead').slice(0, 3).map(item => item.id))} compact />
                  <Btn theme={theme} label="Needs attention" onPress={() => setPicked(list.filter(item => item.health === 'unhealthy' || item.state === 'restarting' || item.state === 'dead' || (item.state === 'exited' && item.exitCode !== null && item.exitCode !== 0)).slice(0, 3).map(item => item.id))} compact />
                  {picked.length === 0 ? null : <Btn theme={theme} label="Same image" onPress={() => { const first = list.find(item => item.id === picked[0]); if (first !== undefined) setPicked(list.filter(item => item.image === first.image).slice(0, 3).map(item => item.id)) }} compact />}
                  {picked.length === 0 ? null : <Btn theme={theme} label="Same project" onPress={() => { const first = list.find(item => item.id === picked[0]); if (first !== undefined && first.composeProject !== null) setPicked(list.filter(item => item.composeProject === first.composeProject).slice(0, 3).map(item => item.id)) }} compact />}
                </Row>
              ) : null}
            </View>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: CONTENT_INSET, paddingTop: 10, paddingBottom: 18, gap: GRID_GAP }}>
              {containers.loading && list.length === 0 ? <Spinner theme={theme} /> : null}
              {!containers.loading && list.length === 0 ? <Empty theme={theme} text={containers.error === null ? 'No containers match this filter.' : 'Could not read containers.'} /> : null}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'stretch', gap: GRID_GAP }}>
                {list.map(container => (
                  <View
                    key={container.id}
                    style={{
                      width: cardWidth > 0 ? cardWidth : '100%',
                      alignSelf: 'stretch',
                    }}
                  >
                    {merging ? (
                      <Row gap={6} style={{ paddingBottom: 4 }}>
                        <Checkbox theme={theme} checked={picked.includes(container.id)} label="" onPress={() => setPicked(previous => previous.includes(container.id) ? previous.filter(id => id !== container.id) : previous.length >= 3 ? previous : [...previous, container.id])} />
                      </Row>
                    ) : null}
                    <ContainerCard theme={theme} container={container} allowMutations={canMutate} busy={busy} onOpen={() => { setSelected(container); setDetailTab('overview') }} onLogs={() => { setSelected(container); setDetailTab('logs') }} onStats={() => { setSelected(container); setDetailTab('stats') }} onTerminal={remoteReadOnly ? undefined : () => { void terminal(container) }} onAction={action => setConfirm({ action, container, target })} />
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        ) : null}

        {hasTargets && segment === 'images' ? <View style={{ flex: 1, minHeight: 0, paddingHorizontal: CONTENT_INSET, paddingTop: 10, paddingBottom: CONTENT_INSET }}><ImagesView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /></View> : null}
        {hasTargets && segment === 'networks' ? <View style={{ flex: 1, minHeight: 0, paddingHorizontal: CONTENT_INSET, paddingTop: 10, paddingBottom: CONTENT_INSET }}><NetworksView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /></View> : null}
        {hasTargets && segment === 'volumes' ? <View style={{ flex: 1, minHeight: 0, paddingHorizontal: CONTENT_INSET, paddingTop: 10, paddingBottom: CONTENT_INSET }}><VolumesView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /></View> : null}
        {hasTargets && segment === 'disk' ? <View style={{ flex: 1, minHeight: 0, paddingHorizontal: CONTENT_INSET, paddingTop: 10, paddingBottom: CONTENT_INSET }}><DiskView theme={theme} target={target} generation={generation} /></View> : null}

        {hasTargets && segment === 'compose' ? (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: CONTENT_INSET, paddingTop: 10, paddingBottom: 18, gap: GRID_GAP }}>
            {projects.length === 0 ? <Empty theme={theme} text="No Compose projects among these containers." /> : null}
            {projects.map(project => {
              const members = list.filter(item => item.composeProject === project)
              return (
                <Card key={project} theme={theme}>
                  <Row wrap>
                    <Label theme={theme}>{project}</Label>
                    <Badge theme={theme} text={`${String(members.filter(item => item.state === 'running').length)} running`} tone="good" />
                    <Badge theme={theme} text={`${String(members.length)} containers`} tone="neutral" />
                    <View style={{ flex: 1 }} />
                    <Btn theme={theme} label={composeProject === project ? 'Hide services' : 'Services'} onPress={() => setComposeProject(composeProject === project ? null : project)} compact />
                    <Btn theme={theme} label="Merged logs" icon="FileText" onPress={() => { setComposeProject(project); setComposeLogs(true) }} compact />
                  </Row>
                  {composeProject === project ? members.map(member => (
                    <Row key={member.id}><Badge theme={theme} text={member.composeService ?? member.name} tone="info" /><Badge theme={theme} text={member.state} tone={stateTone(member.state)} /><Body theme={theme} mono>{member.name}</Body></Row>
                  )) : null}
                </Card>
              )
            })}
            {(() => {
              const loose = list.filter(item => item.composeProject === null)
              if (loose.length === 0) return null
              return (
                <Card theme={theme}>
                  <Row wrap><Label theme={theme}>Other containers (non-compose)</Label><Badge theme={theme} text={`${String(loose.length)} containers`} tone="neutral" /></Row>
                  {loose.map(item => <Row key={item.id}><Badge theme={theme} text={item.state} tone={stateTone(item.state)} /><Body theme={theme} mono>{item.name}</Body><Body theme={theme} muted>{item.image}</Body></Row>)}
                </Card>
              )
            })()}
          </ScrollView>
        ) : null}
      </View>

      <TargetPicker
        theme={theme}
        open={targetPickerOpen}
        targets={targets}
        current={target}
        connecting={connectingLocal}
        onClose={() => setTargetPickerOpen(false)}
        onPick={chooseTarget}
        onConnectLocal={connectLocalTarget}
      />

      {confirm === null ? null : (
        <ConfirmDialog
          theme={theme}
          open
          title={`${confirm.action} ${confirm.container.name}`}
          message={confirm.action === 'remove'
            ? 'Remove this container? The container configuration and writable layer are deleted (data volumes are not). This runs docker rm without -f, so the container must be stopped first.'
            : `Run docker ${confirm.action} on ${confirm.container.name}?`}
          confirmLabel={busy ? 'Running…' : confirm.action}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void act() }}
        />
      )}
    </View>
  )
}
