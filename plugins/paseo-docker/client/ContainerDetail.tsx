/** Container details: overview + one-shot exec, logs, and live stats. */

import { useRpc, useSubscription } from '@getpaseo/plugin/client'
import { ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useMemo, useState } from 'react'
import { Text, View } from 'react-native'

import { execRpc, inspectRpc, statsRpc, statsWatch } from '../shared/contracts'
import type { ContainerDetail, ContainerStats } from '../shared/types'
import { LogsView } from './Logs'
import { Badge, Banner, Body, Btn, Card, Field, Input, Label, Row, Select, Spinner } from './ui'
import type { Theme } from './ui'
import { dateText, errorMessage, formatPercent, healthTone, portText, stateTone } from './format'

type Tab = 'overview' | 'logs' | 'stats'

function Sparkline({ theme, values, color }: { theme: Theme; values: number[]; color: string }) {
  const max = Math.max(1, ...values)
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-end', height: 36, gap: 1 }}>
      {values.map((value, index) => (
        <View key={index} style={{ width: 3, height: Math.max(1, Math.round(value / max * 34)), backgroundColor: color, borderRadius: 1 }} />
      ))}
    </View>
  )
}

function StatsTab({ theme, target, id, pollIntervalSec, name }: { theme: Theme; target: string; id: string; pollIntervalSec: number; name: string }) {
  const load = useRpc(statsRpc)
  const [snapshot, setSnapshot] = useState<ContainerStats | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [history, setHistory] = useState<{ cpu: number[]; mem: number[] }>({ cpu: [], mem: [] })
  const [live, setLive] = useState(false)
  const [status, setStatus] = useState('snapshot')

  const refresh = (): void => {
    load({ ...(target === '' ? {} : { target }), ids: [id] }).then(result => {
      const stats = (result as { stats?: ContainerStats[] }).stats ?? []
      setSnapshot(stats[0] ?? null)
      setError(null)
    }).catch(cause => setError(errorMessage(cause)))
  }

  useEffect(() => {
    refresh()
    if (live) return
    const timer = setInterval(refresh, pollIntervalSec * 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, id, pollIntervalSec, live])

  const onLiveStats = (stats: ContainerStats): void => {
    setSnapshot(stats)
    setHistory(previous => ({
      cpu: [...previous.cpu, stats.cpuPercent ?? 0].slice(-60),
      mem: [...previous.mem, stats.memPercent ?? 0].slice(-60),
    }))
  }

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10 }}>
      <Card theme={theme}>
        <Row wrap>
          <Label theme={theme}>{name}</Label>
          <Badge theme={theme} text={status} tone={status === 'live' ? 'good' : 'neutral'} />
          <Btn theme={theme} label={live ? 'Stop live' : 'Follow live'} variant={live ? 'primary' : 'secondary'} onPress={() => setLive(value => !value)} compact />
          <Btn theme={theme} label="Refresh" icon="refresh-cw" onPress={refresh} compact />
        </Row>
        {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
      </Card>
      {live ? (
        <LiveStats
          theme={theme}
          target={target}
          id={id}
          onStats={onLiveStats}
          onEnd={reason => { setLive(false); setStatus(`ended (${reason})`); refresh() }}
          onError={message => setError(message)}
        />
      ) : null}
      {snapshot === null ? <Spinner theme={theme} /> : (
        <Card theme={theme}>
          <Field theme={theme} name="CPU" value={formatPercent(snapshot.cpuPercent)} />
          <Field theme={theme} name="Memory" value={`${snapshot.memUsage || '—'} (${formatPercent(snapshot.memPercent)})`} />
          <Field theme={theme} name="Network" value={snapshot.netIO || '—'} />
          <Field theme={theme} name="Block IO" value={snapshot.blockIO || '—'} />
          <Field theme={theme} name="PIDs" value={snapshot.pids === null ? '—' : String(snapshot.pids)} />
          {history.cpu.length > 1 ? (
            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>CPU % · 60 samples</Text>
              <Sparkline theme={theme} values={history.cpu} color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Memory % · 60 samples</Text>
              <Sparkline theme={theme} values={history.mem} color={theme.colors.statusSuccess} />
            </View>
          ) : null}
        </Card>
      )}
    </ScrollView>
  )
}

function LiveStats({ theme, target, id, onStats, onEnd, onError }: {
  theme: Theme
  target: string
  id: string
  onStats(stats: ContainerStats): void
  onEnd(reason: string): void
  onError(message: string): void
}) {
  useSubscription(
    statsWatch,
    { ...(target === '' ? {} : { target }), ids: [id] },
    event => {
      if (event.kind === 'end') { onEnd(event.reason); return }
      if (event.kind === 'error') { onError(event.message); return }
      if (event.kind === 'stats') onStats(event.stats as ContainerStats)
    },
  )
  return null
}

export function ContainerDetailScreen({ theme, target, id, name, allowExec, ssh, execTimeoutSec, pollIntervalSec, logTailDefault, agentId, initialTab, onBack }: {
  theme: Theme
  target: string
  id: string
  name: string
  allowExec: boolean
  ssh: boolean
  execTimeoutSec: number
  pollIntervalSec: number
  logTailDefault: number
  agentId?: string
  initialTab?: Tab
  onBack(): void
}) {
  const [tab, setTab] = useState<Tab>(initialTab ?? 'overview')
  const load = useRpc(inspectRpc)
  const runExec = useRpc(execRpc)
  const [detail, setDetail] = useState<ContainerDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [command, setCommand] = useState('')
  const [execResult, setExecResult] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = (): void => {
    load({ ...(target === '' ? {} : { target }), id }).then(result => {
      const details = (result as { details?: ContainerDetail[] }).details ?? []
      setDetail(details[0] ?? null)
      setError(null)
    }).catch(cause => setError(errorMessage(cause)))
  }

  useEffect(refresh, [target, id])

  const exec = async (): Promise<void> => {
    if (command.trim() === '') return
    setBusy(true)
    setExecResult(null)
    try {
      const result = await runExec({ ...(target === '' ? {} : { target }), id, command, timeoutSec: execTimeoutSec }) as { result?: { code: number | null; stdout: string; stderr: string; truncated: boolean; durationMs: number } }
      const value = result.result
      setExecResult(value === undefined ? 'No result.' : `[exit code: ${value.code === null ? 'null' : String(value.code)} · ${String(value.durationMs)} ms${value.truncated ? ' · truncated' : ''}]\n${[value.stdout, value.stderr].filter(part => part !== '').join('\n') || '(no output)'}`)
    } catch (cause) {
      setExecResult(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const tabs = useMemo(() => ([
    { value: 'overview' as const, label: 'Overview' },
    { value: 'logs' as const, label: 'Logs' },
    { value: 'stats' as const, label: 'Stats' },
  ]), [])

  if (tab === 'logs') {
    return <LogsView theme={theme} sources={[{ target, id, name }]} title={`${name} · logs`} tailDefault={logTailDefault} pollIntervalSec={pollIntervalSec} onBack={() => setTab('overview')} agentId={agentId} />
  }

  return (
    <View style={{ flex: 1, gap: 8 }}>
      <Card theme={theme}>
        <Row wrap>
          <Btn theme={theme} label="Back" icon="arrow-left" onPress={onBack} compact />
          <Label theme={theme}>{name}</Label>
          {detail === null ? null : (
            <>
              <Badge theme={theme} text={`${detail.state}${detail.health === null ? '' : ` / ${detail.health}`}`} tone={healthTone(detail.health) === 'neutral' ? stateTone(detail.state) : healthTone(detail.health)} />
              <Body theme={theme} muted>{target === '' ? 'local' : target}</Body>
            </>
          )}
          <View style={{ flex: 1 }} />
          <Btn theme={theme} label="Refresh" icon="refresh-cw" onPress={refresh} compact />
        </Row>
        <Select theme={theme} value={tab} options={tabs} onChange={value => setTab(value as Tab)} />
        {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
      </Card>

      {tab === 'stats' ? <StatsTab theme={theme} target={target} id={id} pollIntervalSec={pollIntervalSec} name={name} /> : null}

      {tab === 'overview' ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10 }}>
          {detail === null ? <Spinner theme={theme} /> : (
            <>
              <Card theme={theme}>
                <Label theme={theme}>State</Label>
                <Field theme={theme} name="Image" value={detail.image} mono />
                <Field theme={theme} name="ID" value={detail.id} mono />
                <Field theme={theme} name="Created" value={dateText(detail.created)} />
                <Field theme={theme} name="Started" value={dateText(detail.startedAt)} />
                <Field theme={theme} name="Finished" value={dateText(detail.finishedAt)} />
                <Field theme={theme} name="Exit code" value={detail.exitCode === null ? '—' : String(detail.exitCode)} />
                <Field theme={theme} name="OOM killed" value={detail.oomKilled ? 'yes' : 'no'} />
                <Field theme={theme} name="Restarts" value={`${detail.restartCount === null ? '—' : String(detail.restartCount)} (${detail.restartPolicy ?? 'no policy'})`} />
                <Field theme={theme} name="Platform" value={detail.platform} />
                <Field theme={theme} name="PIDs" value={detail.pid === null ? '—' : String(detail.pid)} />
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Ports</Label>
                {detail.ports.length === 0 ? <Body theme={theme} muted>No published ports.</Body> : detail.ports.map((port, index) => <Body key={index} theme={theme} mono>{portText(port)}</Body>)}
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Mounts</Label>
                {detail.mounts.length === 0 ? <Body theme={theme} muted>No mounts.</Body> : detail.mounts.map((mount, index) => (
                  <Field key={index} theme={theme} name={`${mount.type}${mount.readWrite ? '' : ' (ro)'}`} value={`${mount.source} → ${mount.destination}`} mono />
                ))}
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Networks</Label>
                {detail.networks.length === 0 ? <Body theme={theme} muted>No networks.</Body> : detail.networks.map((network, index) => (
                  <Field key={index} theme={theme} name={network.name} value={network.ip ?? '—'} mono />
                ))}
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Startup</Label>
                <Field theme={theme} name="Entrypoint" value={detail.entrypoint} mono />
                <Field theme={theme} name="Command" value={detail.command} mono />
                <Field theme={theme} name="Working dir" value={detail.workingDir} mono />
                <Field theme={theme} name="User" value={detail.user} mono />
                {detail.healthLogTail === null ? null : <Field theme={theme} name="Health log" value={detail.healthLogTail} mono />}
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>One-shot exec</Label>
                <Body theme={theme} muted>{allowExec ? 'Runs docker exec <container> sh -c <command> without a TTY.' : ssh ? 'Grant Allow exec on this SSH target in Settings → Plugins → Docker.' : 'Allow exec is off. Turn it on in Settings → Plugins → Docker, or copy the exec command into a terminal.'}</Body>
                <Row>
                  <Input theme={theme} value={command} onChangeText={setCommand} placeholder="ls -la /app" />
                  <Btn theme={theme} label={busy ? 'Running…' : 'Run'} variant="primary" disabled={!allowExec || busy || command.trim() === ''} onPress={() => { void exec() }} />
                </Row>
                {execResult === null ? null : <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace', fontSize: 11 }}>{execResult}</Text>}
              </Card>
            </>
          )}
        </ScrollView>
      ) : null}
    </View>
  )
}
