/** The Docker surface: containers, compose, images, networks, volumes, disk, overview. */

import { usePaseo, useRpc, useSubscription } from '@getpaseo/plugin/client'
import { copyText } from '@getpaseo/plugin/client/ui'
import { useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native'

import { actionRpc, connectLocalRpc, eventsWatch } from '../shared/contracts'
import type { ContainerEvent, ContainerSummary, DockerTarget } from '../shared/types'
import { useAttention, useContainers, useDisk, useDockerConfig, useOverview } from './data'
import { ContainerDetailScreen } from './ContainerDetail'
import { ImagesView } from './Images'
import { LogsView } from './Logs'
import { NetworksView, VolumesView } from './Resources'
import { Badge, Banner, Body, Btn, Card, Checkbox, ConfirmDialog, Empty, Icon, IconBtn, Input, Label, Row, Spinner, TabBar } from './ui'
import type { Theme } from './ui'
import { dateText, errorMessage, healthTone, portsText, stampText, stateTone, timeText } from './format'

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
  initial?: { target: string; segment: Segment }
  onPersist?: (state: { target: string; segment: Segment }) => void
}

interface ConfirmState {
  action: 'start' | 'stop' | 'restart' | 'remove'
  container: ContainerSummary
  target: string
}

const EVENT_LIMIT = 50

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
    <Row align="flex-start" gap={6}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 56 }}>{name}</Text>
      <Text selectable numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: 'monospace', flex: 1 }}>{value === '' ? '—' : value}</Text>
    </Row>
  )
}

function ContainerCard({ theme, container, allowMutations, onOpen, onLogs, onStats, onTerminal, onAction, busy }: {
  theme: Theme
  container: ContainerSummary
  allowMutations: boolean
  onOpen(): void
  onLogs(): void
  onStats(): void
  onTerminal(): void
  onAction(action: 'start' | 'stop' | 'restart' | 'remove'): void
  busy: boolean
}) {
  const running = container.state === 'running'
  return (
    <Card theme={theme} style={{ padding: 0, gap: 0, minHeight: 190 }}>
      <Pressable onPress={onOpen} accessibilityRole="button" accessibilityLabel={`Open ${container.name}`} style={{ paddingHorizontal: 13, paddingTop: 11, paddingBottom: 7 }}>
        <Row wrap gap={7}>
          <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: '600', fontFamily: 'monospace' }} numberOfLines={1}>{container.name}</Text>
          <View style={{ flex: 1 }} />
          <Badge theme={theme} text={running ? 'Running' : container.state === 'exited' ? 'Stopped' : container.state} tone={stateTone(container.state)} />
          {container.health === null ? null : <Badge theme={theme} text={container.health} tone={healthTone(container.health)} />}
        </Row>
      </Pressable>
      <View style={{ paddingHorizontal: 13, paddingBottom: 9, gap: 3 }}>
        <FieldRow theme={theme} name="Image" value={container.image} />
        <FieldRow theme={theme} name="ID" value={container.shortId} />
        <FieldRow theme={theme} name="Ports" value={container.ports.length === 0 ? 'No port mappings' : portsText(container.ports, container.networks)} />
        <FieldRow theme={theme} name="Created" value={container.createdAt === null ? container.runningFor : stampText(container.createdAt)} />
        {container.composeProject === null ? null : <FieldRow theme={theme} name="compose" value={`${container.composeProject}/${container.composeService ?? '?'}`} />}
      </View>
      <Row gap={6} style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingHorizontal: 11, paddingVertical: 7 }}>
        <IconBtn theme={theme} icon="Terminal" label="Open a terminal" onPress={onTerminal} />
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
  const { theme, compact, agentId, workspaceId, hostId, allowMutations, allowExec, dockerBin, execTimeoutSec, pollIntervalSec, logTailDefault, initial, onPersist } = props
  const config = useDockerConfig()
  // The DinD profile pins the local CLI server-side. The Terminal action must
  // not honor a settings-supplied dockerBin there either.
  const terminalBin = config.data?.profile === 'dind' ? '/usr/bin/docker' : dockerBin
  const paseo = usePaseo()
  const { width } = useWindowDimensions()
  const [target, setTarget] = useState(initial?.target ?? '')
  const [segment, setSegment] = useState<Segment>(initial?.segment ?? 'containers')
  const [all, setAll] = useState(false)
  const [stateFilter, setStateFilter] = useState<'all' | 'running' | 'stopped' | 'unhealthy'>('all')
  const [autoRefresh, setAutoRefresh] = useState(false)
  const [query, setQuery] = useState('')
  const [targetMenuOpen, setTargetMenuOpen] = useState(false)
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
  const canMutate = allowMutations && config.data?.grants?.allowMutations?.granted === true
  const canExec = allowExec && config.data?.grants?.allowExec?.granted === true
  const columns = width >= 640 && !compact ? 2 : 1

  useEffect(() => {
    if (targets.length === 0) return
    if (target !== '' && targets.some(entry => entry.name === target)) return
    setTarget(targets[0]!.name)
  }, [targets, target])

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
  const setSegmentTab = (value: Segment): void => { setSegment(value); setMerging(false); setPicked([]); setSelected(null); setComposeProject(null) }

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
    if (workspaceId === '') {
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

  if (segment === 'overview') {
    const groups = overviewData.containers
    const attentionGroups = overviewData.groups
    const unreachable = groups.filter(group => !group.ok).length
    const rows = attentionGroups.flatMap(group => (group.data?.items ?? []).map(item => ({ ...item, target: group.target })))
    return (
      <View style={{ flex: 1, gap: 8 }}>
        <Card theme={theme} style={{ paddingVertical: 8 }}>
          <Row wrap>
            <Btn theme={theme} label="Back" icon="ArrowLeft" onPress={() => setSegmentTab('containers')} compact />
            <Label theme={theme}>Overview · all targets</Label>
            <View style={{ flex: 1 }} />
            <Btn theme={theme} label="Refresh" icon="RefreshCw" onPress={() => overviewData.reload()} compact />
            <Checkbox theme={theme} checked={autoRefresh} label="Auto refresh" onPress={() => setAutoRefresh(value => !value)} />
            {unreachable === 0 ? null : <Badge theme={theme} text={`${String(unreachable)} unreachable`} tone="bad" />}
          </Row>
        </Card>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {groups.map(group => {
              const data = group.data ?? []
              const running = data.filter(item => item.state === 'running').length
              const stopped = data.filter(item => item.state === 'exited' || item.state === 'dead').length
              const unhealthy = data.filter(item => item.health === 'unhealthy').length
              return (
                <Card key={group.target} theme={theme} style={{ minWidth: 190, flexGrow: 1, borderColor: group.ok ? theme.colors.border : theme.colors.statusDanger }}>
                  <Row><Body theme={theme} mono>{group.target}</Body><Badge theme={theme} text={group.label} tone="neutral" /></Row>
                  {group.loading === true ? <Row><Spinner theme={theme} /><Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>reading…</Text></Row> : group.ok ? (
                    <Row wrap gap={6}>
                      <Badge theme={theme} text={`${String(running)} running`} tone="good" />
                      <Badge theme={theme} text={`${String(stopped)} stopped`} tone="neutral" />
                      <Badge theme={theme} text={`${String(unhealthy)} unhealthy`} tone={unhealthy === 0 ? 'neutral' : 'bad'} />
                    </Row>
                  ) : <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>{group.error ?? 'unreachable'}</Text>}
                  <Btn theme={theme} label="Open target" compact onPress={() => { setTarget(group.target); setSegment('containers') }} />
                </Card>
              )
            })}
          </View>
          <Card theme={theme}>
            <Label theme={theme}>Containers needing attention</Label>
            {rows.length === 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{overviewData.loading ? 'Reading…' : 'All good.'}</Text> : rows.map(item => (
              <Pressable key={`${item.target}:${item.id}`} onPress={() => { setTarget(item.target); setSegment('containers'); setSelected({ id: item.id, name: item.name } as ContainerSummary) }}>
                <Row gap={8}>
                  <Badge theme={theme} text={item.reasons.join(',')} tone="bad" />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontFamily: 'monospace' }}>{item.name}</Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{item.target} · {item.status}</Text>
                </Row>
              </Pressable>
            ))}
          </Card>
        </ScrollView>
      </View>
    )
  }

  if (selected !== null) {
    if (detailTab === 'logs') {
      return <LogsView theme={theme} sources={[{ target, id: selected.id, name: selected.name }]} title={`${selected.name} · logs`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => setSelected(null)} agentId={agentId} />
    }
    return <ContainerDetailScreen theme={theme} target={target} id={selected.id} name={selected.name} allowExec={canExec} execTimeoutSec={execTimeoutSec} pollIntervalSec={pollIntervalSec} logTailDefault={logTailDefault} agentId={agentId} initialTab={detailTab} onBack={() => { setSelected(null); setDetailTab('overview') }} />
  }

  if (merged) {
    const sources = list.filter(item => picked.includes(item.id)).map(item => ({ target, id: item.id, name: item.name }))
    return <LogsView theme={theme} sources={sources} title={`Merged logs · ${String(sources.length)} containers`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => { setMerged(false); setMerging(false); setPicked([]) }} agentId={agentId} />
  }

  if (composeLogs && composeProject !== null) {
    const sources = list.filter(item => item.composeProject === composeProject).map(item => ({ target, id: item.id, name: item.composeService ?? item.name }))
    return <LogsView theme={theme} sources={sources} title={`${composeProject} · merged logs`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => setComposeLogs(false)} agentId={agentId} />
  }

  const projects = [...new Set(list.map(item => item.composeProject).filter((value): value is string => value !== null))]
  const tabOptions: { value: string; label: string }[] = [
    { value: 'overview', label: 'Overview' },
    { value: 'containers', label: 'Containers' },
    { value: 'images', label: 'Image' },
    { value: 'compose', label: 'Compose' },
    { value: 'networks', label: 'Network' },
    { value: 'volumes', label: 'Volumes' },
    { value: 'disk', label: 'Disk' },
  ]

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Row gap={8} style={{ paddingBottom: 2 }}>
        <Icon name="Container" size={17} color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: '600' }}>Docker containers</Text>
        <View style={{ flex: 1 }} />
        <Badge theme={theme} text={canMutate ? 'read / write' : allowMutations ? 'grant required' : 'read-only'} tone="neutral" />
        <Btn theme={theme} label="Refresh" icon="RefreshCw" compact onPress={bump} />
        <IconBtn theme={theme} icon="X" label="Close Docker panel" onPress={() => setNotice('Close the Docker panel with the tab close button.')} />
      </Row>
      <Row wrap={false} gap={8} style={{ alignItems: 'center' }}>
        <View style={{ position: 'relative', zIndex: 20 }}>
          {hasTargets ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Choose Docker target"
              onPress={() => setTargetMenuOpen(value => !value)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: theme.colors.accent, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 5, backgroundColor: theme.colors.surface2 }}
            >
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 10.5, fontWeight: '600', maxWidth: 190 }}>
                {(() => {
                  const entry = targets.find(item => item.name === target) ?? targets[0]
                  if (entry === undefined) return 'No target'
                  return `${entry.name} · ${entry.kind === 'local' ? 'local' : (entry.book !== undefined && entry.book !== '' ? entry.book : `${entry.username ?? ''}@${entry.host ?? ''}`)}`
                })()}
              </Text>
              <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : <Badge theme={theme} text="No targets" tone="warn" />}
          {targetMenuOpen && hasTargets ? (
            <View style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, minWidth: 250, backgroundColor: theme.colors.surface1, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingVertical: 4, zIndex: 30, elevation: 8 }}>
              {targets.map(entry => (
                <Pressable
                  key={entry.name}
                  accessibilityRole="button"
                  accessibilityLabel={`Use target ${entry.name}`}
                  onPress={() => { setTarget(entry.name); setTargetMenuOpen(false); setSelected(null); setMerging(false); setPicked([]); bump() }}
                  style={{ paddingHorizontal: 10, paddingVertical: 7, backgroundColor: entry.name === target ? theme.colors.surface2 : 'transparent' }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{entry.name} · {entry.kind === 'local' ? 'local' : (entry.book !== undefined && entry.book !== '' ? entry.book : `${entry.username ?? ''}@${entry.host ?? ''}`)}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexShrink: 1 }} contentContainerStyle={{ alignItems: 'center' }}>
          <TabBar
            theme={theme}
            compact
            joined
            value={segment}
            options={tabOptions}
            onChange={value => setSegmentTab(value as Segment)}
          />
        </ScrollView>
        <Btn
          theme={theme}
          label="Aggregate"
          compact
          variant={merging ? 'primary' : 'secondary'}
          onPress={() => { setSegment('containers'); setMerging(value => !value); setPicked([]) }}
        />
      </Row>

      {!hasTargets ? (
        <Card theme={theme}>
          <Empty theme={theme} text="No Docker targets are configured yet." action={<Btn theme={theme} label="Connect local" variant="primary" icon="Plus" onPress={() => { connectLocal({}).then(() => config.reload()).catch(cause => setError(errorMessage(cause))) }} />} />
        </Card>
      ) : null}

      {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
      {notice === null ? null : <Banner theme={theme} tone="info">{notice}</Banner>}

      {hasTargets && segment === 'containers' ? (
        <View style={{ flex: 1, gap: 7 }}>
          <Card theme={theme} style={{ paddingVertical: 8 }}>
            <Row wrap gap={8}>
              <View style={{ flex: 1, minWidth: 220 }}><Input theme={theme} value={query} onChangeText={setQuery} placeholder="Search name / image / ID" /></View>
              <TabBar theme={theme} compact value={stateFilter} options={[{ value: 'all', label: 'All' }, { value: 'running', label: 'Running' }, { value: 'stopped', label: 'Stopped' }, { value: 'unhealthy', label: 'Unhealthy' }]} onChange={value => setStateFilter(value)} />
              <Checkbox theme={theme} checked={all} label="Include stopped" onPress={() => setAll(value => !value)} />
              <Checkbox theme={theme} checked={autoRefresh} label="Auto refresh" onPress={() => setAutoRefresh(value => !value)} />
            </Row>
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
            {containers.error === null ? null : <Banner theme={theme} tone="bad" title="Target unreachable">{containers.error}</Banner>}
          </Card>
          <Activity theme={theme} target={target} onEvent={bump} />
          {attention.data !== null && attention.data.length > 0 ? <Banner theme={theme} tone="warn" title={`${String(attention.data.length)} container(s) need attention`}>{attention.data.slice(0, 4).map(item => `${item.name}: ${item.reasons.join(', ')}`).join(' · ')}</Banner> : null}
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 12 }}>
            {containers.loading && list.length === 0 ? <Spinner theme={theme} /> : null}
            {!containers.loading && list.length === 0 ? <Empty theme={theme} text={containers.error === null ? 'No containers match this filter.' : 'Could not read containers.'} /> : null}
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
              {list.map(container => (
                <View key={container.id} style={{ width: columns === 2 ? '49%' : '100%', flexGrow: 1, minWidth: columns === 2 ? 280 : undefined }}>
                  {merging ? (
                    <Row gap={6} style={{ paddingBottom: 4 }}>
                      <Checkbox theme={theme} checked={picked.includes(container.id)} label="" onPress={() => setPicked(previous => previous.includes(container.id) ? previous.filter(id => id !== container.id) : previous.length >= 3 ? previous : [...previous, container.id])} />
                    </Row>
                  ) : null}
                  <ContainerCard theme={theme} container={container} allowMutations={canMutate} busy={busy} onOpen={() => { setSelected(container); setDetailTab('overview') }} onLogs={() => { setSelected(container); setDetailTab('logs') }} onStats={() => { setSelected(container); setDetailTab('stats') }} onTerminal={() => { void terminal(container) }} onAction={action => setConfirm({ action, container, target })} />
                </View>
              ))}
            </View>
          </ScrollView>
        </View>
      ) : null}

      {hasTargets && segment === 'images' ? <ImagesView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /> : null}
      {hasTargets && segment === 'networks' ? <NetworksView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /> : null}
      {hasTargets && segment === 'volumes' ? <VolumesView theme={theme} target={target} allowMutations={canMutate} generation={generation} onChanged={bump} /> : null}
      {hasTargets && segment === 'disk' ? <DiskView theme={theme} target={target} generation={generation} /> : null}

      {hasTargets && segment === 'compose' ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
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
