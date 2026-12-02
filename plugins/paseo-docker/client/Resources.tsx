/** Networks and volumes: list, detail, remove and prune. */

import { useRpc } from '@getpaseo/plugin/client'
import { ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useState } from 'react'
import { Pressable, Text, View } from 'react-native'

import { networkInspectRpc, networkPruneRpc, networkRemoveRpc, volumeInspectRpc, volumePruneRpc, volumeRemoveRpc } from '../shared/contracts'
import type { NetworkDetail, VolumeDetail } from '../shared/types'
import { useNetworks, useVolumes } from './data'
import { Badge, Banner, Body, Btn, Card, ConfirmDialog, Field, Input, Label, Row, Spinner } from './ui'
import { dateText, errorMessage } from './format'
import type { Theme } from './ui'

export function NetworksView({ theme, target, allowMutations, generation, onChanged }: {
  theme: Theme
  target: string
  allowMutations: boolean
  generation: number
  onChanged(): void
}) {
  const networks = useNetworks(target, generation)
  const inspect = useRpc(networkInspectRpc)
  const remove = useRpc(networkRemoveRpc)
  const prune = useRpc(networkPruneRpc)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<NetworkDetail | null>(null)
  const [confirm, setConfirm] = useState<{ kind: 'remove'; name: string } | { kind: 'prune' } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (selected === null) { setDetail(null); return }
    inspect({ ...(target === '' ? {} : { target }), name: selected }).then(result => {
      setDetail((result as { network?: { detail: NetworkDetail } }).network?.detail ?? null)
    }).catch(cause => setError(errorMessage(cause)))
  }, [selected, target])

  const act = async (): Promise<void> => {
    if (confirm === null) return
    setBusy(true)
    setError(null)
    try {
      if (confirm.kind === 'remove') await remove({ ...(target === '' ? {} : { target }), name: confirm.name })
      else await prune({ ...(target === '' ? {} : { target }) })
      setConfirm(null)
      networks.reload()
      onChanged()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  if (selected !== null) {
    return (
      <View style={{ flex: 1, minHeight: 0 }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10 }}>
          <Card theme={theme}>
            <Row wrap>
              <Btn theme={theme} label="Back" icon="arrow-left" onPress={() => setSelected(null)} compact />
              <Label theme={theme}>{selected}</Label>
              {allowMutations ? <Btn theme={theme} label="Remove" icon="trash-2" variant="danger" compact onPress={() => setConfirm({ kind: 'remove', name: selected })} /> : null}
            </Row>
            {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
          </Card>
          {detail === null ? <Spinner theme={theme} /> : (
            <>
              <Card theme={theme}>
                <Field theme={theme} name="ID" value={detail.id} mono />
                <Field theme={theme} name="Driver" value={detail.driver} />
                <Field theme={theme} name="Scope" value={detail.scope} />
                <Field theme={theme} name="Created" value={dateText(detail.created)} />
                <Field theme={theme} name="Subnets" value={detail.subnets.map(subnet => `${subnet.subnet}${subnet.gateway === '' ? '' : ` via ${subnet.gateway}`}`).join(', ')} mono />
                <Field theme={theme} name="Flags" value={[detail.internal ? 'internal' : '', detail.attachable ? 'attachable' : '', detail.ingress ? 'ingress' : '', detail.enableIpv6 ? 'ipv6' : ''].filter(Boolean).join(', ')} />
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Connected containers</Label>
                {detail.containers.length === 0 ? <Body theme={theme} muted>No containers.</Body> : detail.containers.map(container => (
                  <Field key={container.id} theme={theme} name={container.name} value={`${container.ipv4 || '—'}${container.ipv6 === '' ? '' : ` / ${container.ipv6}`}`} mono />
                ))}
              </Card>
            </>
          )}
        </ScrollView>
        <ConfirmDialog
          theme={theme}
          open={confirm !== null}
          title="Remove network"
          message={`Remove ${selected}? A network with attached containers is refused by Docker.`}
          confirmLabel={busy ? 'Running…' : 'Remove'}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void act() }}
        />
      </View>
    )
  }

  const list = (networks.data ?? []).filter(network => query.trim() === '' || network.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Card theme={theme}>
        <Row wrap>
          <Input theme={theme} value={query} onChangeText={setQuery} placeholder="Search networks" />
          <Btn theme={theme} label="Refresh" icon="refresh-cw" onPress={networks.reload} compact />
          <Btn theme={theme} label="Prune unused" icon="trash-2" disabled={!allowMutations} onPress={() => setConfirm({ kind: 'prune' })} compact />
        </Row>
        {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
        {networks.error === null ? null : <Banner theme={theme} tone="bad">{networks.error}</Banner>}
      </Card>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
        {list.map(network => (
          <Pressable key={network.id} onPress={() => setSelected(network.name)}>
            <Card theme={theme}>
              <Row>
                <View style={{ flex: 1 }}>
                  <Body theme={theme} mono>{network.name}</Body>
                  <Row>
                    <Badge theme={theme} text={network.driver} tone="neutral" />
                    <Badge theme={theme} text={network.scope} tone="neutral" />
                    {network.internal ? <Badge theme={theme} text="internal" tone="warn" /> : null}
                  </Row>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{network.shortId}</Text>
              </Row>
            </Card>
          </Pressable>
        ))}
      </ScrollView>
      <ConfirmDialog
        theme={theme}
        open={confirm !== null}
        title="Prune networks"
        message="Remove every network with no attached container. Compose networks are recreated on the next up. This runs docker network prune -f."
        confirmLabel={busy ? 'Running…' : 'Prune'}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { void act() }}
      />
    </View>
  )
}

export function VolumesView({ theme, target, allowMutations, generation, onChanged }: {
  theme: Theme
  target: string
  allowMutations: boolean
  generation: number
  onChanged(): void
}) {
  const volumes = useVolumes(target, generation)
  const inspect = useRpc(volumeInspectRpc)
  const remove = useRpc(volumeRemoveRpc)
  const prune = useRpc(volumePruneRpc)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<VolumeDetail | null>(null)
  const [confirm, setConfirm] = useState<{ kind: 'remove'; name: string } | { kind: 'prune' } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (selected === null) { setDetail(null); return }
    inspect({ ...(target === '' ? {} : { target }), name: selected }).then(result => {
      setDetail((result as { volume?: { detail: VolumeDetail } }).volume?.detail ?? null)
    }).catch(cause => setError(errorMessage(cause)))
  }, [selected, target])

  const act = async (): Promise<void> => {
    if (confirm === null) return
    setBusy(true)
    setError(null)
    try {
      if (confirm.kind === 'remove') await remove({ ...(target === '' ? {} : { target }), name: confirm.name })
      else await prune({ ...(target === '' ? {} : { target }) })
      setConfirm(null)
      volumes.reload()
      onChanged()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  if (selected !== null) {
    return (
      <View style={{ flex: 1, minHeight: 0 }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 10 }}>
          <Card theme={theme}>
            <Row wrap>
              <Btn theme={theme} label="Back" icon="arrow-left" onPress={() => setSelected(null)} compact />
              <Label theme={theme}>{selected}</Label>
              {allowMutations ? <Btn theme={theme} label="Remove" icon="trash-2" variant="danger" compact onPress={() => setConfirm({ kind: 'remove', name: selected })} /> : null}
            </Row>
            {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
          </Card>
          {detail === null ? <Spinner theme={theme} /> : (
            <Card theme={theme}>
              <Field theme={theme} name="Driver" value={detail.driver} />
              <Field theme={theme} name="Scope" value={detail.scope} />
              <Field theme={theme} name="Mountpoint" value={detail.mountpoint} mono />
              <Field theme={theme} name="Created" value={dateText(detail.created)} />
              <Field theme={theme} name="Options" value={JSON.stringify(detail.options)} mono />
              <Field theme={theme} name="Labels" value={JSON.stringify(detail.labels)} mono />
            </Card>
          )}
        </ScrollView>
        <ConfirmDialog
          theme={theme}
          open={confirm !== null}
          title="Remove volume"
          message={`Remove ${selected}? The data stored in the volume is deleted with it.`}
          confirmLabel={busy ? 'Running…' : 'Remove'}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void act() }}
        />
      </View>
    )
  }

  const list = (volumes.data ?? []).filter(volume => query.trim() === '' || volume.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Card theme={theme}>
        <Row wrap>
          <Input theme={theme} value={query} onChangeText={setQuery} placeholder="Search volumes" />
          <Btn theme={theme} label="Refresh" icon="refresh-cw" onPress={volumes.reload} compact />
          <Btn theme={theme} label="Prune unused" icon="trash-2" disabled={!allowMutations} onPress={() => setConfirm({ kind: 'prune' })} compact />
        </Row>
        {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
        {volumes.error === null ? null : <Banner theme={theme} tone="bad">{volumes.error}</Banner>}
      </Card>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
        {list.map(volume => (
          <Pressable key={volume.name} onPress={() => setSelected(volume.name)}>
            <Card theme={theme}>
              <Body theme={theme} mono>{volume.name}</Body>
              <Row>
                <Badge theme={theme} text={volume.driver} tone="neutral" />
                <Badge theme={theme} text={volume.scope} tone="neutral" />
              </Row>
              <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: 'monospace' }}>{volume.mountpoint}</Text>
            </Card>
          </Pressable>
        ))}
      </ScrollView>
      <ConfirmDialog
        theme={theme}
        open={confirm !== null}
        title="Prune volumes"
        message="Remove unused volumes. The data in them is deleted. Docker 23 and later removes anonymous volumes only without --all; Docker before 23 also removes named volumes that are not in use. Confirm that no data volume must be kept."
        confirmLabel={busy ? 'Running…' : 'Prune'}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { void act() }}
      />
    </View>
  )
}
