/** Host inventory: search, grouping, test, import, CRUD and connect. */

import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Text, View } from 'react-native'
import type { ImportResult, SshPanelHostSummary, TestResult } from '../../shared/protocol'
import type { SshApi } from '../api'
import { errorMessage } from '../api'
import { Banner, Badge, Button, Card, ConfirmModal, Empty, KeyValue, Loading, Row, SectionTitle, SelectField, TextField } from '../components/ui'
import { HostForm } from '../HostForm'

type GroupBy = 'none' | 'environment' | 'tags'

interface HostGroup {
  key: string
  hosts: SshPanelHostSummary[]
}

export function groupHosts(hosts: SshPanelHostSummary[], groupBy: GroupBy): HostGroup[] {
  if (groupBy === 'none') return [{ key: '', hosts }]
  const buckets = new Map<string, SshPanelHostSummary[]>()
  const push = (key: string, host: SshPanelHostSummary): void => {
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [host])
    else bucket.push(host)
  }
  for (const host of hosts) {
    if (groupBy === 'environment') push(host.environment ?? '', host)
    else if (host.tags.length === 0) push('', host)
    else for (const tag of host.tags) push(tag, host)
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)))
    .map(([key, group]) => ({ key, hosts: group }))
}

export function HostsTab({
  theme,
  compact,
  api,
  onConnect,
}: {
  theme: PluginTheme
  compact: boolean
  api: SshApi
  onConnect: (alias: string) => void
}) {
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [groupBy, setGroupBy] = useState<GroupBy>('none')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [tests, setTests] = useState<Record<string, TestResult>>({})
  const [notice, setNotice] = useState<string | null>(null)
  const [skips, setSkips] = useState<ImportResult['skippedBlocks']>([])
  const [error, setError] = useState<string | null>(null)
  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; host: SshPanelHostSummary } | null>(null)
  const [deleting, setDeleting] = useState<SshPanelHostSummary | null>(null)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300)
    return () => { clearTimeout(timer) }
  }, [search])

  const hostsQuery = useQuery({
    queryKey: ['ssh-hosts', query],
    queryFn: () => api.listHosts({ query: query === '' ? undefined : query }),
  })
  const keysQuery = useQuery({ queryKey: ['ssh-keys'], queryFn: () => api.listKeys({}) })

  const hosts = hostsQuery.data?.hosts ?? []
  const groups = useMemo(() => groupHosts(hosts, groupBy), [hosts, groupBy])

  const runTest = async (alias: string): Promise<void> => {
    setTesting(previous => ({ ...previous, [alias]: true }))
    try {
      const result = await api.testHost({ alias })
      setTests(previous => ({ ...previous, [alias]: result }))
    } catch (cause) {
      setTests(previous => ({ ...previous, [alias]: { ok: false, error: errorMessage(cause) } }))
    } finally {
      setTesting(previous => ({ ...previous, [alias]: false }))
    }
  }

  const runGroupTest = async (group: HostGroup): Promise<void> => {
    await Promise.all(group.hosts.map(host => runTest(host.alias)))
  }

  const remove = async (): Promise<void> => {
    if (deleting === null) return
    const alias = deleting.alias
    setDeleting(null)
    try {
      await api.deleteHost({ alias })
      await hostsQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const importConfig = async (): Promise<void> => {
    setImporting(true)
    setError(null)
    try {
      const result = await api.importHosts({})
      setNotice(`Parsed ${result.parsed} blocks, added ${result.added} hosts, skipped ${result.skipped}.`)
      setSkips(result.skippedBlocks)
      await hostsQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setImporting(false)
    }
  }

  const importDsh = async (): Promise<void> => {
    setImporting(true)
    setError(null)
    try {
      const result = await api.importDshHosts({})
      if (result.error !== undefined) setError(result.error)
      else setNotice(`Imported ${result.imported} hosts and ${result.keysImported} managed keys from the DSH store (${result.skipped} skipped).`)
      await hostsQuery.refetch()
      await keysQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setImporting(false)
    }
  }

  const renderHost = (host: SshPanelHostSummary) => {
    const test = tests[host.alias]
    return (
      <Card key={host.alias} theme={theme}>
        <Row gap={8}>
          <Text style={{ color: theme.colors.foreground, fontWeight: '700', fontSize: 14 }}>{host.alias}</Text>
          <Badge theme={theme} label={host.auth === 'key' ? 'key' : host.auth === 'password' ? 'password' : 'agent'} tone={host.auth === 'key' && !host.keyReady ? 'danger' : 'muted'} />
          {host.proxyCommand !== undefined && <Badge theme={theme} label="proxy" tone="info" />}
          {host.forwardAgent && <Badge theme={theme} label="agent-fwd" tone="warning" />}
          {host.environment !== undefined && <Badge theme={theme} label={host.environment} tone="accent" />}
        </Row>
        <KeyValue theme={theme} name="Target">{host.user}@{host.host}:{host.port}</KeyValue>
        {host.proxyJump.length > 0 && <KeyValue theme={theme} name="Jump">{host.proxyJump.join(' → ')}</KeyValue>}
        {host.tags.length > 0 && <KeyValue theme={theme} name="Tags">{host.tags.join(', ')}</KeyValue>}
        {host.location !== undefined && <KeyValue theme={theme} name="Location">{host.location}</KeyValue>}
        {host.description !== undefined && <KeyValue theme={theme} name="Note">{host.description}</KeyValue>}
        {test !== undefined && (
          <Text style={{ color: test.ok ? theme.colors.statusSuccess : theme.colors.statusDanger, fontSize: 12 }}>
            {test.ok ? `Connected (${test.latencyMs ?? 0} ms)` : `Failed: ${test.error ?? 'unknown error'}`}
          </Text>
        )}
        <Row gap={6}>
          <Button theme={theme} compact title={testing[host.alias] ? 'Testing…' : 'Test'} onPress={() => { void runTest(host.alias) }} disabled={testing[host.alias] === true} />
          <Button theme={theme} compact title="Edit" onPress={() => setDialog({ mode: 'edit', host })} />
          <Button theme={theme} compact title="Delete" variant="danger" onPress={() => setDeleting(host)} />
          <Button theme={theme} compact title="Connect" variant="primary" onPress={() => onConnect(host.alias)} />
        </Row>
      </Card>
    )
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
        <Row gap={8}>
          <TextField theme={theme} label="Search" value={search} onChangeText={setSearch} placeholder="alias, host, tag…" />
          <SelectField
            theme={theme}
            label="Group by"
            value={groupBy}
            options={[{ label: 'None', value: 'none' }, { label: 'Environment', value: 'environment' }, { label: 'Tags', value: 'tags' }]}
            onChange={value => setGroupBy(value as GroupBy)}
          />
        </Row>
        <Row gap={6}>
          <Button theme={theme} title="Add host" variant="primary" onPress={() => setDialog({ mode: 'create' })} />
          <Button theme={theme} title={importing ? 'Working…' : 'Import ~/.ssh/config'} onPress={() => { void importConfig() }} disabled={importing} />
          <Button theme={theme} title="Import DSH store" onPress={() => { void importDsh() }} disabled={importing} />
        </Row>
        {notice !== null && <Banner theme={theme} tone="ok">{notice}</Banner>}
        {skips.length > 0 && (
          <Card theme={theme}>
            <SectionTitle theme={theme}>Skipped blocks</SectionTitle>
            {skips.slice(0, 12).map(skip => (
              <Text key={`${skip.name}:${skip.reason}`} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{skip.name} — {skip.reason}</Text>
            ))}
            {skips.length > 12 && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{skips.length - 12} more…</Text>}
          </Card>
        )}
        {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
        {hostsQuery.isLoading && <Loading theme={theme} />}
        {hostsQuery.isError && <Banner theme={theme} tone="error">{errorMessage(hostsQuery.error)}</Banner>}
        {!hostsQuery.isLoading && hosts.length === 0 && <Empty theme={theme}>No hosts configured. Add one or import ~/.ssh/config.</Empty>}

        {groupBy === 'none' && hosts.map(renderHost)}
        {groupBy !== 'none' && groups.map(group => {
          const isCollapsed = collapsed[group.key] === true
          const label = group.key === '' ? (groupBy === 'tags' ? 'No tags' : 'No environment') : group.key
          return (
            <Card key={group.key} theme={theme}>
              <Row gap={8}>
                <Button theme={theme} compact title={`${isCollapsed ? '▸' : '▾'} ${label}`} onPress={() => setCollapsed(previous => ({ ...previous, [group.key]: !isCollapsed }))} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{group.hosts.length} host(s)</Text>
                <Button theme={theme} compact title="Test all" onPress={() => { void runGroupTest(group) }} />
              </Row>
              {!isCollapsed && <View style={{ gap: 8 }}>{group.hosts.map(renderHost)}</View>}
            </Card>
          )
        })}
      </ScrollView>

      {dialog !== null && (
        <HostForm
          theme={theme}
          compact={compact}
          api={api}
          editing={dialog.mode === 'edit' ? dialog.host : null}
          keys={keysQuery.data?.keys ?? []}
          onClose={() => setDialog(null)}
          onSaved={() => { setDialog(null); void hostsQuery.refetch() }}
        />
      )}
      <ConfirmModal
        theme={theme}
        open={deleting !== null}
        title="Delete host"
        message={deleting === null ? '' : `Delete host "${deleting.alias}"? Its tunnels will be stopped and its pooled connection closed.`}
        confirmLabel="Delete"
        onConfirm={() => { void remove() }}
        onCancel={() => setDeleting(null)}
      />
    </View>
  )
}
