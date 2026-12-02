/** Images: list, detail, pull progress, remove and prune. */

import { useRpc, useSubscription } from '@getpaseo/plugin/client'
import { ScrollView } from '@getpaseo/plugin/client/ui'
import { useEffect, useRef, useState } from 'react'
import { Pressable, Text, View } from 'react-native'

import { imageInspectRpc, imagePruneRpc, imageRemoveRpc, pullWatch } from '../shared/contracts'
import type { ImageDetail, ImageHistoryEntry, ImageSummary } from '../shared/types'
import { useImages } from './data'
import { Badge, Banner, Body, Btn, Card, ConfirmDialog, Field, Input, Label, Row, Spinner } from './ui'
import { dateText, errorMessage, formatBytes } from './format'
import type { Theme } from './ui'

function PullView({ theme, target, refName, onDone, onStop }: { theme: Theme; target: string; refName: string; onDone(): void; onStop(): void }) {
  const [layers, setLayers] = useState<{ key: string; text: string }[]>([])
  const lineSeq = useRef(0)
  const [status, setStatus] = useState('connecting')
  const [error, setError] = useState<string | null>(null)

  useSubscription(
    pullWatch,
    { ...(target === '' ? {} : { target }), ref: refName },
    event => {
      if (event.kind === 'ready') { setStatus('pulling'); return }
      if (event.kind === 'error') { setError(event.message); setStatus('error'); return }
      if (event.kind === 'end') {
        setStatus(event.code === 0 ? 'complete' : `failed (exit code ${String(event.code)})`)
        onDone()
        return
      }
      if (event.kind === 'line') {
        const text = event.text.replace(/\r/g, '').trimEnd()
        if (text === '') return
        const match = /^([A-Za-z0-9]+):\s+(.*)$/.exec(text)
        const key = match === null ? `line-${String(layers.length)}` : match[1]!
        const value = match === null ? text : `${match[1]!}: ${match[2]!}`
        setLayers(previous => {
          const index = previous.findIndex(layer => layer.key === key)
          if (index === -1) return [...previous, { key, text: value }].slice(-200)
          const next = [...previous]
          next[index] = { key, text: value }
          return next
        })
      }
    },
  )

  return (
    <Card theme={theme}>
      <Row wrap>
        <Label theme={theme}>Pulling {refName}</Label>
        <Badge theme={theme} text={status} tone={status === 'complete' ? 'good' : status === 'error' ? 'bad' : 'info'} />
        <View style={{ flex: 1 }} />
        <Btn theme={theme} label="Stop" icon="square" variant="danger" onPress={onStop} compact />
      </Row>
      {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
      <ScrollView style={{ maxHeight: 240 }} contentContainerStyle={{ gap: 2 }}>
        {layers.map(layer => <Text key={layer.key} selectable style={{ color: theme.colors.foreground, fontFamily: 'monospace', fontSize: 11 }}>{layer.text}</Text>)}
      </ScrollView>
    </Card>
  )
}

export function ImagesView({ theme, target, allowMutations, generation, onChanged }: {
  theme: Theme
  target: string
  allowMutations: boolean
  generation: number
  onChanged(): void
}) {
  const images = useImages(target, generation)
  const inspect = useRpc(imageInspectRpc)
  const remove = useRpc(imageRemoveRpc)
  const prune = useRpc(imagePruneRpc)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<ImageSummary | null>(null)
  const [detail, setDetail] = useState<{ ref: string; detail: ImageDetail; history: ImageHistoryEntry[]; historyError: string | null } | null>(null)
  const [confirm, setConfirm] = useState<{ kind: 'remove' | 'prune'; ref?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pullRef, setPullRef] = useState('')
  const [pulling, setPulling] = useState('')

  useEffect(() => {
    if (selected === null) { setDetail(null); return }
    inspect({ ...(target === '' ? {} : { target }), ref: selected.reference }).then(result => {
      setDetail((result as { image?: typeof detail }).image ?? null)
    }).catch(cause => setError(errorMessage(cause)))
  }, [selected, target])

  const list = (images.data ?? []).filter(image => query.trim() === '' || image.reference.toLowerCase().includes(query.trim().toLowerCase()))

  const act = async (): Promise<void> => {
    if (confirm === null) return
    setBusy(true)
    setError(null)
    try {
      if (confirm.kind === 'remove' && confirm.ref !== undefined) {
        await remove({ ...(target === '' ? {} : { target }), ref: confirm.ref })
      } else {
        await prune({ ...(target === '' ? {} : { target }) })
      }
      setConfirm(null)
      images.reload()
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
              <Label theme={theme}>{selected.reference}</Label>
              <Badge theme={theme} text={selected.shortId} tone="neutral" />
              {allowMutations ? <Btn theme={theme} label="Remove" icon="trash-2" variant="danger" compact onPress={() => setConfirm({ kind: 'remove', ref: selected.reference })} /> : null}
            </Row>
            {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
          </Card>
          {detail === null ? <Spinner theme={theme} /> : (
            <>
              <Card theme={theme}>
                <Label theme={theme}>Overview</Label>
                <Field theme={theme} name="ID" value={detail.detail.id} mono />
                <Field theme={theme} name="Size" value={formatBytes(detail.detail.size)} />
                <Field theme={theme} name="Virtual size" value={formatBytes(detail.detail.virtualSize)} />
                <Field theme={theme} name="Created" value={dateText(detail.detail.created)} />
                <Field theme={theme} name="Platform" value={`${detail.detail.os}/${detail.detail.architecture}`} />
                <Field theme={theme} name="Layers" value={String(detail.detail.layerCount)} />
                <Field theme={theme} name="Layer IDs" value={detail.detail.layers.slice(0, 6).map(layer => layer.replace(/^sha256:/, '').slice(0, 12)).join(', ')} mono />
                <Field theme={theme} name="Entrypoint" value={detail.detail.entrypoint} mono />
                <Field theme={theme} name="Command" value={detail.detail.command} mono />
                <Field theme={theme} name="Exposed" value={detail.detail.exposedPorts.join(', ')} mono />
                <Field theme={theme} name="Digest" value={detail.detail.repoDigests.join(', ')} mono />
                <Field theme={theme} name="Tags" value={detail.detail.repoTags.join(', ')} mono />
              </Card>
              <Card theme={theme}>
                <Label theme={theme}>Build history</Label>
                {detail.history.length === 0 ? <Body theme={theme} muted>No build history.</Body> : detail.history.map((entry, index) => (
                  <Row key={index} align="flex-start">
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 96 }}>{entry.sizeText}</Text>
                    <Text selectable style={{ color: theme.colors.foreground, fontSize: 11, fontFamily: 'monospace', flex: 1 }}>{entry.createdBy}</Text>
                  </Row>
                ))}
                {detail.historyError === null ? null : <Banner theme={theme} tone="warn">{detail.historyError}</Banner>}
              </Card>
            </>
          )}
        </ScrollView>
        <ConfirmDialog
          theme={theme}
          open={confirm !== null}
          title="Remove image"
          message={`Remove ${confirm?.ref ?? ''}? The image must not be referenced by a container or child image. This runs docker image rm without -f.`}
          confirmLabel={busy ? 'Running…' : 'Remove'}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { void act() }}
        />
      </View>
    )
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <Card theme={theme}>
        <Row wrap>
          <Input theme={theme} value={query} onChangeText={setQuery} placeholder="Search images" />
          <Btn theme={theme} label="Refresh" icon="refresh-cw" onPress={images.reload} compact />
          <Btn theme={theme} label={allowMutations ? 'Prune dangling' : 'Prune dangling (off)'} icon="trash-2" disabled={!allowMutations} onPress={() => setConfirm({ kind: 'prune' })} compact />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{String(list.length)} / {String((images.data ?? []).length)} images</Text>
        </Row>
        <Row>
          <Input theme={theme} value={pullRef} onChangeText={setPullRef} placeholder="Pull image (e.g. alpine:3.20)" />
          <Btn theme={theme} label="Pull" icon="download" disabled={!allowMutations || pullRef.trim() === ''} onPress={() => setPulling(pullRef.trim())} compact />
        </Row>
        {allowMutations && pulling !== '' ? <PullView theme={theme} target={target} refName={pulling} onDone={() => { setPulling(''); images.reload() }} onStop={() => setPulling('')} /> : null}
        {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}
        {images.error === null ? null : <Banner theme={theme} tone="bad">{images.error}</Banner>}
      </Card>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 8 }}>
        <Row>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>REFERENCE</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 72 }}>SIZE</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 120 }}>CREATED</Text>
        </Row>
        {list.map(image => (
          <Pressable key={image.id} onPress={() => setSelected(image)}>
            <Card theme={theme}>
              <Row>
                <View style={{ flex: 1 }}>
                  <Body theme={theme} mono>{image.reference}</Body>
                  <Row>
                    <Badge theme={theme} text={image.shortId} tone="neutral" />
                    {image.dangling ? <Badge theme={theme} text="dangling" tone="warn" /> : null}
                  </Row>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 72 }}>{image.sizeText}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: 120 }}>{image.createdSince}</Text>
              </Row>
            </Card>
          </Pressable>
        ))}
      </ScrollView>
      <ConfirmDialog
        theme={theme}
        open={confirm !== null}
        title={confirm?.kind === 'prune' ? 'Prune dangling images' : 'Remove image'}
        message={confirm?.kind === 'prune'
          ? 'Remove all dangling (untagged) images. Images with a tag are not touched. This runs docker image prune -f.'
          : `Remove ${confirm?.ref ?? ''}? The image must not be referenced by a container or child image.`}
        confirmLabel={busy ? 'Running…' : confirm?.kind === 'prune' ? 'Prune' : 'Remove'}
        busy={busy}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { void act() }}
      />
    </View>
  )
}
