/** Create/edit a managed private-key reference. Key contents are never read. */

import { Modal } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useState } from 'react'
import { Text, View } from 'react-native'
import type { SshKeySummary } from '../shared/protocol'
import type { SshApi } from './api'
import { errorMessage } from './api'
import { Banner, Button, Row, TextField, ToggleRow } from './components/ui'

export function KeyForm({
  theme,
  api,
  editing,
  onClose,
  onSaved,
}: {
  theme: PluginTheme
  api: SshApi
  editing: SshKeySummary | null
  onClose: () => void
  onSaved: () => void
}) {
  const [name, setName] = useState(editing?.name ?? '')
  const [path, setPath] = useState(editing?.path ?? '')
  const [passphrase, setPassphrase] = useState('')
  const [clearPassphrase, setClearPassphrase] = useState(false)
  const [note, setNote] = useState(editing?.note ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async (): Promise<void> => {
    if (name.trim() === '' || path.trim() === '') {
      setError('Enter both a key name and path.')
      return
    }
    setSaving(true)
    setError(null)
    try {
      const payload = {
        name: name.trim(),
        path: path.trim(),
        note,
        ...(passphrase !== '' ? { passphrase } : editing !== null && clearPassphrase ? { passphrase: null } : {}),
      }
      if (editing === null) await api.createKey(payload)
      else await api.updateKey({ id: editing.id, patch: payload })
      onSaved()
    } catch (cause) {
      setError(errorMessage(cause))
      setSaving(false)
    }
  }

  return (
    <Modal open onOpenChange={value => { if (!value) onClose() }} title={editing === null ? 'Add managed key' : `Edit ${editing.name}`}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <TextField theme={theme} label="Name" value={name} onChangeText={setName} />
          <TextField theme={theme} label="Private key path" value={path} onChangeText={setPath} placeholder="~/.ssh/id_ed25519" hint="Only file metadata is checked; key contents are never copied or read." />
          <TextField theme={theme} label="Passphrase" value={passphrase} onChangeText={setPassphrase} secureTextEntry hint="Optional. Stored in plaintext in the daemon-local 0600 host file." />
          {editing?.hasPassphrase === true && (
            <ToggleRow theme={theme} label="Clear the saved passphrase" value={clearPassphrase} onValueChange={value => { setClearPassphrase(value); if (value) setPassphrase('') }} />
          )}
          <TextField theme={theme} label="Note" value={note} onChangeText={setNote} />
          {editing !== null && editing.usedBy.length > 0 && (
            <Banner theme={theme} tone="info">{editing.usedBy.length} host(s) reference this key: {editing.usedBy.join(', ')}. Editing this record does not rewrite their stored paths or credentials.</Banner>
          )}
          {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}
          <Row>
            <Button theme={theme} title="Cancel" onPress={onClose} disabled={saving} />
            <Button theme={theme} title={saving ? 'Saving…' : 'Save'} variant="primary" onPress={() => { void save() }} disabled={saving} />
          </Row>
        </View>
      </Modal.Content>
    </Modal>
  )
}
