/** Single-container and merged log views, shared by every log path. */

import { usePaseo, useRpc, useSubscription } from '@getpaseo/plugin/client'
import { copyText, ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'
import type { ScrollView as NativeScrollView } from 'react-native'

import { logsRpc, logsWatch } from '../shared/contracts'
import { DockerDialog } from './dialogs'
import type { Theme } from './ui'
import { Badge, Banner, Body, Btn, Card, Input, Label, Row, Select } from './ui'
import { downloadFilename, errorMessage } from './format'
import { saveTextFile } from './web'

export interface LogSource {
  target: string
  id: string
  name: string
}

interface LogEntry {
  seq: number
  stream: 'stdout' | 'stderr'
  text: string
  timestamp: string | null
  source: string
}

const BUFFER_LIMIT = 5000

type Level = 'all' | 'info' | 'warn' | 'error'

function levelRank(level: string): number {
  switch (level) {
    case 'trace': return 0
    case 'debug': return 1
    case 'info': return 2
    case 'warn': return 3
    case 'error': return 4
    default: return 2
  }
}

function levelOf(text: string): string | null {
  const match = /\b(TRACE|DEBUG|INFO|WARN|WARNING|ERROR|FATAL|CRITICAL)\b/i.exec(text.slice(0, 80))
  if (match === null) return null
  const value = match[1]!.toLowerCase()
  if (value === 'warning') return 'warn'
  if (value === 'fatal' || value === 'critical') return 'error'
  return value
}

function splitTimestamp(line: string): { timestamp: string | null; text: string } {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?)\s(.*)$/.exec(line)
  if (match === null) return { timestamp: null, text: line }
  return { timestamp: match[1]!, text: match[2]! }
}

function SourceStream({ source, tail, timestamps, onLine, onState, retryKey }: {
  source: LogSource
  tail: number
  timestamps: boolean
  onLine(entry: LogEntry, source: LogSource): void
  onState(state: 'connecting' | 'live' | 'closed' | 'error', message?: string): void
  retryKey: number
}) {
  const seq = useRef(0)
  const subscription = useSubscription(
    logsWatch,
    {
      ...(source.target === '' ? {} : { target: source.target }),
      id: source.id,
      tail,
      ...(timestamps ? { timestamps: true } : {}),
    },
    event => {
      if (event.kind === 'ready') { onState('live'); return }
      if (event.kind === 'line') {
        seq.current += 1
        const parsed = splitTimestamp(event.text)
        onLine({
          seq: seq.current,
          stream: event.channel,
          text: parsed.text,
          timestamp: parsed.timestamp,
          source: source.name,
        }, source)
        return
      }
      if (event.kind === 'end') {
        onState('closed', `stream ended (${event.reason}${event.code === null || event.code === undefined ? '' : `, exit code ${String(event.code)}`})`)
        return
      }
      onState('error', event.message)
    },
  )
  useEffect(() => {
    onState(subscription.status === 'live' ? 'live' : subscription.status === 'error' ? 'error' : subscription.status === 'closed' ? 'closed' : 'connecting', subscription.status === 'error' ? subscription.error.message : undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subscription.status, retryKey])
  return null
}

export function LogsView({ theme, sources, title, tailDefault, timestampsDefault = false, pollIntervalSec = 5, onBack, agentId }: {
  theme: Theme
  sources: LogSource[]
  title: string
  tailDefault: number
  timestampsDefault?: boolean
  pollIntervalSec?: number
  onBack(): void
  agentId?: string
}) {
  const [entries, setEntries] = useState<LogEntry[]>([])
  const [paused, setPaused] = useState(false)
  const [pausedEntries, setPausedEntries] = useState<LogEntry[]>([])
  const [query, setQuery] = useState('')
  const [level, setLevel] = useState<Level>('all')
  const [timestamps, setTimestamps] = useState(timestampsDefault)
  const [tail, setTail] = useState(tailDefault)
  const [live, setLive] = useState(true)
  const [retry, setRetry] = useState(0)
  const [streamTail, setStreamTail] = useState(tailDefault)
  const [status, setStatus] = useState<string>('connecting')
  const [statusError, setStatusError] = useState<string | null>(null)
  const [byTime, setByTime] = useState(false)
  const [asked, setAsked] = useState<{ text: string; index: number } | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [stick, setStick] = useState(true)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const paseo = usePaseo()
  const loadLogs = useRpc(logsRpc)
  const scrollRef = useRef<NativeScrollView | null>(null)
  const retryDelay = useRef(1200)
  const seq = useRef(0)

  const note = (message: string): void => setNotice(message)

  const addLines = (incoming: LogEntry[]): void => {
    if (paused) {
      setPausedEntries(previous => [...previous, ...incoming].slice(-BUFFER_LIMIT))
      return
    }
    setEntries(previous => [...previous, ...incoming].slice(-BUFFER_LIMIT))
  }

  const levels = useMemo(() => {
    const map = new Map<number, string>()
    let previous = 'info'
    for (const entry of entries) {
      const found = levelOf(entry.text)
      const current = found ?? previous
      map.set(entry.seq, current)
      previous = current
    }
    return map
  }, [entries])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const threshold = levelRank(level)
    const filtered = entries.filter(entry => {
      if (needle !== '' && !entry.text.toLowerCase().includes(needle)) return false
      if (level !== 'all' && levelRank(levels.get(entry.seq) ?? 'info') < threshold) return false
      return true
    })
    return byTime
      ? [...filtered].sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? '') || a.seq - b.seq)
      : filtered
  }, [entries, query, level, levels, byTime])

  const refreshSnapshot = (): void => {
    for (const source of sources) {
      loadLogs({
        ...(source.target === '' ? {} : { target: source.target }),
        id: source.id,
        tail,
        ...(timestamps ? { timestamps: true } : {}),
      }).then((result: any) => {
        const text: string = result?.logs?.text ?? ''
        const lines = text.split(/\r?\n/)
        if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
        const incoming: LogEntry[] = lines.map(line => {
          seq.current += 1
          const parsed = splitTimestamp(line)
          return { seq: seq.current, stream: 'stdout', text: parsed.text, timestamp: parsed.timestamp, source: source.name }
        })
        setEntries(previous => {
          const withoutSource = previous.filter(entry => entry.source !== source.name)
          return [...withoutSource, ...incoming].slice(-BUFFER_LIMIT)
        })
        setStatus('snapshot')
        setStatusError(null)
      }).catch(cause => {
        setStatus('error')
        setStatusError(errorMessage(cause))
      })
    }
  }

  useEffect(() => {
    if (live || !autoRefresh) return
    refreshSnapshot()
    const timer = setInterval(refreshSnapshot, Math.max(1, pollIntervalSec) * 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, autoRefresh, tail, timestamps, sources.map(source => `${source.target}:${source.id}`).join('|'), pollIntervalSec])

  useEffect(() => {
    if (!stick || paused || visible.length === 0) return
    const timer = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: false }), 30)
    return () => clearTimeout(timer)
  }, [visible.length, stick, paused])

  const reconnect = (backfill = false): void => {
    setStreamTail(backfill ? tail : 0)
    setRetry(value => value + 1)
    setStatus('connecting')
    setStatusError(null)
  }

  useEffect(() => {
    if (status !== 'error' || !live) return
    const wait = retryDelay.current
    retryDelay.current = Math.min(retryDelay.current * 2, 30_000)
    const timer = setTimeout(() => reconnect(false), wait)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, live])

  const resume = (): void => {
    setEntries(previous => [...previous, ...pausedEntries].slice(-BUFFER_LIMIT))
    setPausedEntries([])
    setPaused(false)
  }

  const exportText = (extension: 'log' | 'md'): string => {
    const header = extension === 'md'
      ? `# ${title}\n\n- Sources: ${sources.map(source => source.name).join(', ')}\n- Lines: ${String(visible.length)}\n- Exported: ${new Date().toISOString()}\n\n\`\`\`\n`
      : ''
    const body = visible.map(entry => `${sources.length > 1 ? `[${entry.source}] ` : ''}${entry.timestamp === null ? '' : `${entry.timestamp} `}${entry.text}`).join('\n')
    return extension === 'md' ? `${header}${body}\n\`\`\`` : body
  }

  const save = async (extension: 'log' | 'md'): Promise<void> => {
    try {
      const outcome = await saveTextFile(downloadFilename('docker-logs', extension), exportText(extension))
      note(outcome === 'downloaded' ? 'Downloaded.' : 'Copied to the clipboard (download is available on web).')
    } catch (error) {
      note(errorMessage(error))
    }
  }

  const promptFor = (entry: LogEntry): string => {
    const index = entries.findIndex(candidate => candidate.seq === entry.seq && candidate.source === entry.source)
    const from = Math.max(0, index - 20)
    const to = Math.min(entries.length, index + 21)
    const slice = entries.slice(from, to)
    return [
      `Container logs selected in the Paseo Docker panel.`,
      `Sources: ${sources.map(source => source.name).join(', ')}`,
      `Window: ${String(slice.length)} lines around ${entry.timestamp ?? 'the selected line'}.`,
      'The content below enters the model context and may contain credentials.',
      '```',
      ...slice.map(line => `${sources.length > 1 ? `[${line.source}] ` : ''}${line.timestamp === null ? '' : `${line.timestamp} `}${line.text}`),
      '```',
    ].join('\n')
  }

  const copyPrompt = async (entry: LogEntry): Promise<void> => {
    try {
      await copyText(promptFor(entry))
      note('Copied with 20 lines of context on each side.')
    } catch (error) {
      note(errorMessage(error))
    }
    setMenuOpen(false)
  }

  const sendPrompt = async (entry: LogEntry): Promise<void> => {
    if (agentId === undefined) return
    try {
      await paseo.agents.ref(agentId).send(promptFor(entry))
      note('Sent to the agent.')
    } catch (error) {
      note(errorMessage(error))
    }
    setMenuOpen(false)
  }

  const toggleLive = (): void => {
    if (live) {
      setLive(false)
      setStatus('snapshot')
      return
    }
    setLive(true)
    setEntries([])
    setPausedEntries([])
    setPaused(false)
    setStick(true)
    retryDelay.current = 1200
    reconnect(true)
  }

  const lineColor = (entry: LogEntry): string => {
    if (entry.stream === 'stderr') return theme.colors.statusWarning
    const rank = levels.get(entry.seq)
    if (rank === 'error') return theme.colors.statusDanger
    if (rank === 'warn') return theme.colors.statusWarning
    return theme.colors.foreground
  }

  const renderBody = (entry: LogEntry): ReactNode => {
    const needle = query.trim()
    if (needle === '') return entry.text
    const lower = entry.text.toLowerCase()
    const at = lower.indexOf(needle.toLowerCase())
    if (at === -1) return entry.text
    return (
      <>
        {entry.text.slice(0, at)}
        <Text style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}>{entry.text.slice(at, at + needle.length)}</Text>
        {entry.text.slice(at + needle.length)}
      </>
    )
  }

  return (
    <View style={{ flex: 1, gap: 8 }}>
      <Card theme={theme}>
        <Row wrap>
          <Btn theme={theme} label="Back" icon="arrow-left" onPress={onBack} compact />
          <Label theme={theme}>{title}</Label>
          <Badge theme={theme} text={status} tone={status === 'live' ? 'good' : status === 'error' ? 'bad' : status === 'snapshot' ? 'neutral' : 'warn'} />
          <View style={{ flex: 1 }} />
          <Row>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>LINES</Text>
            <Select theme={theme} value={String(tail)} options={[50, 100, 200, 500, 1000, 2000, 5000].map(value => ({ value: String(value), label: String(value) }))} onChange={value => { setTail(Number(value)); if (live) reconnect(true) }} />
          </Row>
          <Btn theme={theme} label={timestamps ? 'Timestamps on' : 'Timestamps'} onPress={() => { setTimestamps(value => !value); if (live) reconnect(true) }} compact />
          <Btn theme={theme} label={live ? 'Following' : 'Follow'} variant={live ? 'primary' : 'secondary'} onPress={toggleLive} compact />
          <Btn theme={theme} label="Reconnect" onPress={() => { if (live) reconnect(false); else refreshSnapshot() }} compact />
          <Btn theme={theme} label={autoRefresh ? 'Auto refresh on' : 'Auto refresh'} variant={autoRefresh ? 'primary' : 'secondary'} onPress={() => setAutoRefresh(value => !value)} compact disabled={live} />
          <Btn theme={theme} label={paused ? `Resume +${String(pausedEntries.length)}` : 'Pause'} onPress={() => paused ? resume() : setPaused(true)} compact />
        </Row>
        <Row wrap>
          <Input theme={theme} value={query} onChangeText={setQuery} placeholder="Filter logs" />
          <Select theme={theme} value={level} options={[{ value: 'all', label: 'All levels' }, { value: 'info', label: 'INFO+' }, { value: 'warn', label: 'WARN+' }, { value: 'error', label: 'ERROR+' }]} onChange={value => setLevel(value as Level)} />
          <Btn theme={theme} label="By time" variant={byTime ? 'primary' : 'secondary'} onPress={() => setByTime(value => !value)} compact />
          <Btn theme={theme} label=".log" icon="download" onPress={() => { void save('log') }} compact />
          <Btn theme={theme} label=".md" icon="download" onPress={() => { void save('md') }} compact />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{visible.length === entries.length ? `${String(visible.length)} lines` : `${String(visible.length)} / ${String(entries.length)} lines`}</Text>
        </Row>
        {notice === null ? null : <Body theme={theme} muted>{notice}</Body>}
        {statusError === null ? null : <Banner theme={theme} tone="bad" title="Stream error">{statusError}</Banner>}
      </Card>

      <ScrollView
        ref={scrollRef}
        onScroll={event => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
          const atBottom = contentOffset.y + layoutMeasurement.height >= contentSize.height - 24
          setStick(atBottom)
        }}
        scrollEventThrottle={16}
        style={{ flex: 1, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8 }}
        contentContainerStyle={{ padding: 8, gap: 1 }}
      >
        {visible.length === 0 ? <Body theme={theme} muted>No log lines.</Body> : null}
        {visible.map(entry => (
          <Pressable
            key={`${entry.source}:${String(entry.seq)}`}
            onLongPress={() => { setAsked({ text: entry.text, index: entry.seq }); setMenuOpen(true) }}
            delayLongPress={350}
          >
            <Text selectable style={{ color: lineColor(entry), fontSize: 11, fontFamily: 'monospace' }}>
              {sources.length > 1 ? `[${entry.source}] ` : ''}
              {timestamps && entry.timestamp !== null ? <Text style={{ color: theme.colors.foregroundMuted }}>{entry.timestamp} </Text> : null}
              {renderBody(entry)}
            </Text>
          </Pressable>
        ))}
      </ScrollView>

      {!stick && live ? (
        <View style={{ position: 'absolute', right: 16, bottom: 16 }}>
          <Btn theme={theme} label="Back to bottom" icon="arrow-down" compact onPress={() => { setStick(true); scrollRef.current?.scrollToEnd({ animated: true }) }} />
        </View>
      ) : null}

      {sources.map(source => (
        live ? (
          <SourceStream
            key={`${source.target}:${source.id}:${String(retry)}`}
            source={source}
            tail={streamTail}
            timestamps={timestamps}
            onLine={(entry) => addLines([entry])}
            onState={(state, message) => {
              setStatus(state === 'live' ? 'live' : state === 'connecting' ? 'connecting' : state === 'closed' ? 'closed' : 'error')
              if (state === 'live') retryDelay.current = 1200
              setStatusError(message ?? null)
            }}
            retryKey={retry}
          />
        ) : null
      ))}

      <DockerDialog theme={theme} open={menuOpen} title="Log selection" onClose={() => setMenuOpen(false)}>
        <Card theme={theme}>
          <Body theme={theme} muted>{asked?.text.slice(0, 500)}</Body>
          <Body theme={theme} muted>The selection travels with its source, time window and 20 lines of context on each side. The content enters the model context and may contain credentials.</Body>
          <Row wrap>
            <Btn theme={theme} label="Copy prompt" icon="copy" onPress={() => { if (asked !== null) { const entry = entries.find(item => item.seq === asked.index); if (entry !== undefined) void copyPrompt(entry) } }} />
            {agentId === undefined ? null : <Btn theme={theme} label="Send to agent" variant="primary" icon="send" onPress={() => { if (asked !== null) { const entry = entries.find(item => item.seq === asked.index); if (entry !== undefined) void sendPrompt(entry) } }} />}
            <Btn theme={theme} label="Cancel" onPress={() => setMenuOpen(false)} />
          </Row>
        </Card>
      </DockerDialog>
    </View>
  )
}
