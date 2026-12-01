/** Live local port-forward tunnels, refreshed every five seconds. */

import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Text, View } from 'react-native'
import type { TunnelInfo } from '../../shared/protocol'
import type { SshApi } from '../api'
import { errorMessage } from '../api'
import { Banner, Badge, Button, Card, ConfirmModal, Empty, KeyValue, Loading, Row, SelectField, TextField } from '../components/ui'

export function TunnelsTab({ theme, api, active = true }: { theme: PluginTheme; api: SshApi; active?: boolean }) {
  const hostsQuery = useQuery({ queryKey: ['ssh-hosts', ''], queryFn: () => api.listHosts({}) })
  const tunnelsQuery = useQuery({
    queryKey: ['ssh-tunnels'],
    queryFn: () => api.tunnel({ action: 'list' }),
    refetchInterval: active ? 5000 : false,
  })
  const [alias, setAlias] = useState('')
  const [remotePort, setRemotePort] = useState('')
  const [remoteHost, setRemoteHost] = useState('')
  const [localPort, setLocalPort] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmStopAll, setConfirmStopAll] = useState(false)

  const hosts = hostsQuery.data?.hosts ?? []
  const tunnels = tunnelsQuery.data?.tunnels ?? []
  const selectedAlias = alias === '' ? hosts[0]?.alias ?? '' : alias

  const start = async (): Promise<void> => {
    if (selectedAlias === '' || remotePort.trim() === '') return
    const remotePortNumber = Number(remotePort)
    const localPortNumber = localPort.trim() === '' ? undefined : Number(localPort)
    if (!Number.isInteger(remotePortNumber) || remotePortNumber < 1 || remotePortNumber > 65535) {
      setError('Remote port must be an integer between 1 and 65535.')
      return
    }
    if (localPortNumber !== undefined && (!Number.isInteger(localPortNumber) || localPortNumber < 1 || localPortNumber > 65535)) {
      setError('Local port must be an integer between 1 and 65535.')
      return
    }
    setBusy(true); setError(null); setNotice(null)
    try {
      const result = await api.tunnel({
        action: 'start',
        alias: selectedAlias,
        remotePort: remotePortNumber,
        remoteHost: remoteHost.trim() === '' ? undefined : remoteHost.trim(),
        localPort: localPortNumber,
      })
      if (!result.ok) {
        setError(result.error ?? result.tunnel?.error ?? 'Tunnel failed.')
      } else if (result.tunnel !== undefined) {
        setNotice(`Tunnel up: 127.0.0.1:${result.tunnel.localPort}`)
        setRemotePort(''); setRemoteHost(''); setLocalPort('')
      }
      await tunnelsQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const stop = async (tunnel: TunnelInfo): Promise<void> => {
    setError(null)
    try {
      const result = await api.tunnel({ action: 'stop', tunnelId: tunnel.id })
      if (!result.ok) setError(result.error ?? 'Tunnel not found.')
      await tunnelsQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const stopAll = async (): Promise<void> => {
    setConfirmStopAll(false)
    setBusy(true); setError(null)
    try {
      const result = await api.tunnel({ action: 'stop-all', alias: alias === '' ? undefined : alias })
      setNotice(`Stopped ${result.stopped ?? 0} tunnel(s).`)
      await tunnelsQuery.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
        <Row gap={6}>
          <Button theme={theme} title="Stop all" variant="danger" onPress={() => setConfirmStopAll(true)} disabled={busy} />
          <Button theme={theme} title="Refresh" onPress={() => { void tunnelsQuery.refetch() }} />
        </Row>
        {notice !== null && <Banner theme={theme} tone="ok">{notice}</Banner>}
        {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
        {tunnelsQuery.isLoading && <Loading theme={theme} />}
        {!tunnelsQuery.isLoading && tunnels.length === 0 && <Empty theme={theme}>No active tunnels.</Empty>}
        {tunnels.map(tunnel => (
          <Card key={tunnel.id} theme={theme}>
            <Row gap={8}>
              <Text style={{ color: theme.colors.foreground, fontWeight: '700', fontSize: 14 }}>{tunnel.alias}</Text>
              <Badge theme={theme} label={tunnel.state} tone={tunnel.state === 'forwarding' ? 'success' : tunnel.state === 'failed' ? 'danger' : 'warning'} />
            </Row>
            <KeyValue theme={theme} name="Local">127.0.0.1:{tunnel.localPort}</KeyValue>
            <KeyValue theme={theme} name="Remote">{tunnel.remoteHost}:{tunnel.remotePort}</KeyValue>
            {tunnel.error !== undefined && <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{tunnel.error}</Text>}
            <Row><Button theme={theme} compact title="Stop" variant="danger" onPress={() => { void stop(tunnel) }} /></Row>
          </Card>
        ))}
        <Card theme={theme}>
          <Row gap={8}>
            <SelectField theme={theme} label="Host" value={selectedAlias} options={hosts.map(host => ({ label: host.alias, value: host.alias }))} onChange={setAlias} placeholder="Select host" />
            <TextField theme={theme} label="Remote port" value={remotePort} onChangeText={setRemotePort} keyboardType="number-pad" />
          </Row>
          <Row gap={8}>
            <TextField theme={theme} label="Remote host" value={remoteHost} onChangeText={setRemoteHost} placeholder="127.0.0.1" />
            <TextField theme={theme} label="Local port" value={localPort} onChangeText={setLocalPort} keyboardType="number-pad" placeholder="auto" />
          </Row>
          <Row>
            <Button theme={theme} title="New tunnel" variant="primary" onPress={() => { void start() }} disabled={busy || selectedAlias === '' || remotePort.trim() === ''} />
          </Row>
        </Card>
      </ScrollView>
      <ConfirmModal
        theme={theme}
        open={confirmStopAll}
        title="Stop all tunnels"
        message={alias === '' ? 'Stop every tunnel?' : `Stop every tunnel for ${alias}?`}
        confirmLabel="Stop all"
        onConfirm={() => { void stopAll() }}
        onCancel={() => setConfirmStopAll(false)}
      />
    </View>
  )
}
