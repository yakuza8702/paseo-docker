/** Run one command across selected hosts and inspect per-host results. */

import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useState } from 'react'
import { Text, View } from 'react-native'
import type { ClusterResult } from '../../shared/protocol'
import type { SshApi } from '../api'
import { errorMessage, splitList } from '../api'
import { Banner, Badge, Button, Card, ConfirmModal, Empty, Row, SectionTitle, TextField } from '../components/ui'

export function ClusterTab({ theme, api }: { theme: PluginTheme; api: SshApi }) {
  const [command, setCommand] = useState('')
  const [aliases, setAliases] = useState('')
  const [environment, setEnvironment] = useState('')
  const [tags, setTags] = useState('')
  const [running, setRunning] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [results, setResults] = useState<ClusterResult[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const run = async (): Promise<void> => {
    setConfirming(false)
    if (command.trim() === '' || running) return
    setRunning(true); setError(null)
    try {
      const aliasList = splitList(aliases)
      const tagList = splitList(tags)
      const result = await api.cluster({
        command: command.trim(),
        aliases: aliasList.length > 0 ? aliasList : undefined,
        environment: environment.trim() === '' ? undefined : environment.trim(),
        tags: tagList.length > 0 ? tagList : undefined,
      })
      setResults(result.results)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setRunning(false)
    }
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
        <Card theme={theme}>
          <TextField theme={theme} label="Command" value={command} onChangeText={setCommand} multiline placeholder="uptime && df -h" />
          <Row gap={8}>
            <TextField theme={theme} label="Aliases" value={aliases} onChangeText={setAliases} placeholder="web-1, web-2" hint="At least one selector is required." />
            <TextField theme={theme} label="Environment" value={environment} onChangeText={setEnvironment} placeholder="production" />
          </Row>
          <TextField theme={theme} label="Tags (ALL)" value={tags} onChangeText={setTags} placeholder="web, prod" />
          <Row>
            <Button theme={theme} title={running ? 'Running…' : 'Run'} variant="primary" onPress={() => setConfirming(true)} disabled={running || command.trim() === ''} />
          </Row>
        </Card>
        {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
        {results === null && error === null && <Empty theme={theme}>Type a command and run it on the matching hosts.</Empty>}
        {results !== null && results.length === 0 && <Empty theme={theme}>No hosts matched.</Empty>}
        {results !== null && results.map(result => (
          <Card key={result.alias} theme={theme}>
            <Row gap={8}>
              <Text style={{ color: theme.colors.foreground, fontWeight: '700', fontSize: 14 }}>{result.alias}</Text>
              <Badge theme={theme} label={result.ok ? 'ok' : result.timedOut === true ? 'timed out' : 'failed'} tone={result.ok ? 'success' : result.timedOut === true ? 'warning' : 'danger'} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>exit {result.exitCode ?? '-'}</Text>
              {result.durationMs !== undefined && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{result.durationMs} ms</Text>}
            </Row>
            {result.error !== undefined && <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{result.error}</Text>}
            {result.stdout !== undefined && result.stdout !== '' && (
              <View style={{ gap: 2 }}>
                <SectionTitle theme={theme}>stdout</SectionTitle>
                <Text selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace', fontSize: 12 }}>{result.stdout}</Text>
              </View>
            )}
            {result.stderr !== undefined && result.stderr !== '' && (
              <View style={{ gap: 2 }}>
                <SectionTitle theme={theme}>stderr</SectionTitle>
                <Text selectable style={{ color: theme.colors.statusWarning, fontFamily: 'monospace', fontSize: 12 }}>{result.stderr}</Text>
              </View>
            )}
          </Card>
        ))}
      </ScrollView>
      <ConfirmModal
        theme={theme}
        open={confirming}
        title="Run cluster command"
        message="Run this command on every matching host? It executes for real on the remote servers."
        confirmLabel="Run"
        onConfirm={() => { void run() }}
        onCancel={() => setConfirming(false)}
      />
    </View>
  )
}
