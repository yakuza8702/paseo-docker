/**
 * Terminal tab.
 *
 * The SSH PTY stays on the daemon. The view is Paseo's own terminal tab: the
 * daemon returns a loopback bridge launch, the client creates the terminal in a
 * workspace and focuses it. This is what makes ANSI rendering, input, resize,
 * scrollback and mobile keyboards work without xterm or DOM code.
 */

import { usePaseo, useSettings, useSubscription } from '@getpaseo/plugin/client'
import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Text, View } from 'react-native'
import type { TerminalSessionInfo } from '../../shared/protocol'
import { terminalSettings } from '../../shared/settings'
import { terminalWatch } from '../../shared/contracts'
import type { SshApi } from '../api'
import { errorMessage } from '../api'
import { Banner, Badge, Button, Card, Empty, KeyValue, Loading, Row, SelectField, SectionTitle } from '../components/ui'
import { shortTime } from '../api'

export function TerminalTab({ theme, api, presetAlias, hostId }: { theme: PluginTheme; api: SshApi; presetAlias?: string; hostId: string }) {
  const paseo = usePaseo()
  const hostsQuery = useQuery({ queryKey: ['ssh-hosts', ''], queryFn: () => api.listHosts({}) })
  const workspacesQuery = useQuery({
    queryKey: ['ssh-workspaces'],
    queryFn: async () => (await paseo.workspaces.list()).entries,
  })
  const preferences = useSettings(terminalSettings)
  const [alias, setAlias] = useState(presetAlias ?? '')
  const [workspaceId, setWorkspaceId] = useState('')
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const lastPreset = useRef<string | undefined>(undefined)

  useSubscription(terminalWatch, {}, event => setSessions(event.sessions))

  useEffect(() => {
    void api.terminalList({}).then(result => setSessions(result.sessions)).catch(() => undefined)
  }, [api])

  const hosts = hostsQuery.data?.hosts ?? []
  const workspaces = workspacesQuery.data ?? []

  useEffect(() => {
    if (presetAlias !== undefined && presetAlias !== '' && presetAlias !== lastPreset.current) {
      lastPreset.current = presetAlias
      setAlias(presetAlias)
      return
    }
    if (alias === '' && hosts.length > 0) setAlias(hosts[0]!.alias)
  }, [alias, hosts, presetAlias])

  useEffect(() => {
    if (workspaceId !== '') return
    const saved = preferences.status === 'ready' ? preferences.values.workspaceId : ''
    const candidate = saved !== '' && workspaces.some(workspace => workspace.id === saved)
      ? saved
      : workspaces[0]?.id ?? ''
    if (candidate !== '') setWorkspaceId(candidate)
  }, [preferences, workspaceId, workspaces])

  const chooseWorkspace = (id: string): void => {
    setWorkspaceId(id)
    if (preferences.status === 'ready') {
      void preferences.save({ ...preferences.values, workspaceId: id }, preferences.revision)
    }
  }

  const connect = async (): Promise<void> => {
    if (alias === '') return
    if (workspaceId === '') {
      setError('Paseo terminals live in a workspace. Create or open a workspace first, then choose it here.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    let sessionId: string | undefined
    let terminalId: string | undefined
    try {
      const launch = await api.terminalOpen({ alias, cols: 100, rows: 30 })
      sessionId = launch.sessionId
      const created = await paseo.terminals.create({
        workspaceId,
        cwd: launch.cwd,
        name: launch.name,
        command: launch.command,
        args: launch.args,
        size: { cols: launch.cols, rows: launch.rows },
      })
      terminalId = created.id
      await api.terminalBind({ sessionId: launch.sessionId, terminalId: created.id, workspaceId })
      paseo.terminals.ref({ kind: 'terminal', key: created.id, hostId, id: created.id }).focus()
      setNotice(`Opened ${launch.name} in Paseo's terminal. Answer any 2FA prompt there.`)
      const result = await api.terminalList({})
      setSessions(result.sessions)
    } catch (cause) {
      if (sessionId !== undefined) await api.terminalClose({ sessionId }).catch(() => undefined)
      if (terminalId !== undefined) await paseo.terminals.ref({ kind: 'terminal', key: terminalId, hostId, id: terminalId }).kill().catch(() => undefined)
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const focus = (session: TerminalSessionInfo): void => {
    if (session.terminalId === undefined) return
    try {
      paseo.terminals.ref({ kind: 'terminal', key: session.terminalId, hostId, id: session.terminalId }).focus()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const close = async (session: TerminalSessionInfo): Promise<void> => {
    setError(null)
    try {
      await api.terminalClose({ sessionId: session.id })
      if (session.terminalId !== undefined) {
        try { await paseo.terminals.ref({ kind: 'terminal', key: session.terminalId, hostId, id: session.terminalId }).kill() } catch { /* already gone */ }
      }
      const result = await api.terminalList({})
      setSessions(result.sessions)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const hostOptions = hosts.map(host => ({ label: `${host.alias} (${host.host})`, value: host.alias }))
  const workspaceOptions = workspaces.map(workspace => ({ label: workspace.name || workspace.workspaceDirectory, value: workspace.id }))

  return (
    <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
      <Banner theme={theme} tone="info">
        Terminals open in Paseo's terminal tab, in the selected workspace. Rendering, input, resize, scrollback and mobile keyboards are Paseo's; the SSH shell stays on the daemon. Keyboard-interactive 2FA is answered in the terminal.
      </Banner>
      <Row gap={8}>
        <SelectField theme={theme} label="Host" value={alias} options={hostOptions} onChange={setAlias} placeholder="Select host" disabled={hosts.length === 0} />
        <SelectField theme={theme} label="Terminal workspace" value={workspaceId} options={workspaceOptions} onChange={chooseWorkspace} placeholder="Select workspace" disabled={workspaces.length === 0} />
      </Row>
      <Row>
        <Button theme={theme} title={busy ? 'Connecting…' : 'Connect'} variant="primary" onPress={() => { void connect() }} disabled={busy || alias === ''} />
        <Button theme={theme} title="Refresh" onPress={() => { void api.terminalList({}).then(result => setSessions(result.sessions)).catch(cause => setError(errorMessage(cause))) }} />
      </Row>
      {notice !== null && <Banner theme={theme} tone="ok">{notice}</Banner>}
      {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
      {hostsQuery.isLoading && <Loading theme={theme} />}
      {workspaces.length === 0 && !workspacesQuery.isLoading && (
        <Banner theme={theme} tone="error">No workspace is available. Paseo terminals require a workspace; create one in the app, then return here.</Banner>
      )}
      <SectionTitle theme={theme}>Sessions</SectionTitle>
      {sessions.length === 0 && <Empty theme={theme}>No SSH terminal sessions. Select a host and connect.</Empty>}
      {sessions.map(session => (
        <Card key={session.id} theme={theme}>
          <Row gap={8}>
            <Text style={{ color: theme.colors.foreground, fontWeight: '700', fontSize: 14 }}>{session.alias}</Text>
            <Badge
              theme={theme}
              label={session.status}
              tone={session.status === 'open' ? 'success' : session.status === 'error' ? 'danger' : session.status === 'connecting' ? 'warning' : 'muted'}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{session.cols}×{session.rows}</Text>
          </Row>
          <KeyValue theme={theme} name="Started">{shortTime(session.createdAt)}</KeyValue>
          {session.error !== undefined && <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{session.error}</Text>}
          <Row gap={6}>
            <Button theme={theme} compact title="Focus terminal" variant="primary" onPress={() => focus(session)} disabled={session.terminalId === undefined} />
            <Button theme={theme} compact title={session.status === 'exited' || session.status === 'error' ? 'Dismiss' : 'Close'} variant="danger" onPress={() => { void close(session) }} />
          </Row>
        </Card>
      ))}
    </ScrollView>
  )
}
