/** Managed private-key references. Only paths and metadata are stored. */

import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Text, View } from 'react-native'
import type { SshKeySummary } from '../../shared/protocol'
import type { SshApi } from '../api'
import { errorMessage } from '../api'
import { Banner, Badge, Button, Card, ConfirmModal, Empty, KeyValue, Loading, Row } from '../components/ui'
import { KeyForm } from '../KeyForm'

export function KeysTab({ theme, api }: { theme: PluginTheme; api: SshApi }) {
  const query = useQuery({ queryKey: ['ssh-keys'], queryFn: () => api.listKeys({}) })
  const [dialog, setDialog] = useState<{ mode: 'create' } | { mode: 'edit'; key: SshKeySummary } | null>(null)
  const [deleting, setDeleting] = useState<SshKeySummary | null>(null)
  const [confirmEdit, setConfirmEdit] = useState<SshKeySummary | null>(null)
  const [error, setError] = useState<string | null>(null)

  const remove = async (): Promise<void> => {
    if (deleting === null) return
    const id = deleting.id
    setDeleting(null)
    try {
      await api.deleteKey({ id })
      await query.refetch()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const keys = query.data?.keys ?? []
  return (
    <View style={{ flex: 1, gap: 10 }}>
      <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
        <Row>
          <Button theme={theme} title="Add key" variant="primary" onPress={() => setDialog({ mode: 'create' })} />
        </Row>
        {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
        {query.isLoading && <Loading theme={theme} />}
        {query.isError && <Banner theme={theme} tone="error">{errorMessage(query.error)}</Banner>}
        {!query.isLoading && keys.length === 0 && <Empty theme={theme}>No managed keys yet. A key stores only a local path and optional passphrase; private-key contents are never copied or read.</Empty>}
        {keys.map(key => (
          <Card key={key.id} theme={theme}>
            <Row gap={8}>
              <Text style={{ color: theme.colors.foreground, fontWeight: '700', fontSize: 14 }}>{key.name}</Text>
              <Badge theme={theme} label={key.exists ? 'file exists' : 'file missing'} tone={key.exists ? 'success' : 'danger'} />
              {key.hasPassphrase && <Badge theme={theme} label="passphrase" tone="warning" />}
            </Row>
            <KeyValue theme={theme} name="Path">{key.path}</KeyValue>
            <KeyValue theme={theme} name="Used by">{key.usedBy.length === 0 ? 'unused' : key.usedBy.join(', ')}</KeyValue>
            {key.note !== undefined && <KeyValue theme={theme} name="Note">{key.note}</KeyValue>}
            <Row gap={6}>
              <Button
                theme={theme}
                compact
                title="Edit"
                onPress={() => { if (key.usedBy.length > 0) setConfirmEdit(key); else setDialog({ mode: 'edit', key }) }}
              />
              <Button theme={theme} compact title="Delete" variant="danger" onPress={() => setDeleting(key)} />
            </Row>
          </Card>
        ))}
      </ScrollView>
      {dialog !== null && (
        <KeyForm
          theme={theme}
          api={api}
          editing={dialog.mode === 'edit' ? dialog.key : null}
          onClose={() => setDialog(null)}
          onSaved={() => { setDialog(null); void query.refetch() }}
        />
      )}
      <ConfirmModal
        theme={theme}
        open={confirmEdit !== null}
        title="Edit referenced key"
        message={confirmEdit === null ? '' : `${confirmEdit.usedBy.length} host(s) reference this key: ${confirmEdit.usedBy.join(', ')}. This edits only the managed record; existing host paths and credentials are not rewritten. Continue?`}
        confirmLabel="Continue"
        onConfirm={() => { if (confirmEdit !== null) { setDialog({ mode: 'edit', key: confirmEdit }); setConfirmEdit(null) } }}
        onCancel={() => setConfirmEdit(null)}
      />
      <ConfirmModal
        theme={theme}
        open={deleting !== null}
        title="Delete managed key"
        message={deleting === null ? '' : deleting.usedBy.length === 0
          ? `Delete managed key "${deleting.name}"? Only the managed record is removed; the private-key file is never deleted.`
          : `Delete managed key "${deleting.name}"? ${deleting.usedBy.length} host(s) reference it (${deleting.usedBy.join(', ')}); their stored paths and credentials are not rewritten.`}
        confirmLabel="Delete"
        onConfirm={() => { void remove() }}
        onCancel={() => setDeleting(null)}
      />
    </View>
  )
}
