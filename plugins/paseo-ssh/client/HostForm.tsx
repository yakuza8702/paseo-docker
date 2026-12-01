/** Create/edit one SSH host. Secrets are never pre-filled. */

import { Modal } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'
import type { SshAuthKind, SshKeySummary, SshPanelHostSummary } from '../shared/protocol'
import type { SshApi } from './api'
import { errorMessage, splitList } from './api'
import { Banner, Button, Label, Row, TextField, ToggleRow } from './components/ui'

export interface HostFormProps {
  theme: PluginTheme
  compact: boolean
  api: SshApi
  editing: SshPanelHostSummary | null
  keys: SshKeySummary[]
  onClose: () => void
  onSaved: (host: SshPanelHostSummary) => void
}

interface FormState {
  alias: string
  host: string
  port: string
  user: string
  authKind: SshAuthKind
  keyPath: string
  managedKeyId: string
  passphrase: string
  password: string
  agentPath: string
  proxyJump: string
  proxyCommand: string
  forwardAgent: boolean
  description: string
  environment: string
  tags: string
  location: string
}

function blankOf(editing: SshPanelHostSummary | null): FormState {
  return {
    alias: editing?.alias ?? '',
    host: editing?.host ?? '',
    port: String(editing?.port ?? 22),
    user: editing?.user ?? '',
    authKind: editing?.auth ?? 'key',
    keyPath: editing?.keyPath ?? '',
    managedKeyId: '',
    passphrase: '',
    password: '',
    agentPath: '',
    proxyJump: (editing?.proxyJump ?? []).join(', '),
    proxyCommand: editing?.proxyCommand ?? '',
    forwardAgent: editing?.forwardAgent === true,
    description: editing?.description ?? '',
    environment: editing?.environment ?? '',
    tags: (editing?.tags ?? []).join(', '),
    location: editing?.location ?? '',
  }
}

export function HostForm({ theme, compact, api, editing, keys, onClose, onSaved }: HostFormProps) {
  const [form, setForm] = useState<FormState>(() => blankOf(editing))
  const [keyTouched, setKeyTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Display-only managed-key match for a legacy hand-written key path. The
  // selection is only submitted when the user actually touches the picker.
  useEffect(() => {
    if (editing === null || keyTouched || form.managedKeyId !== '' || form.authKind !== 'key' || form.keyPath === '') return
    const match = keys.find(key => key.path === form.keyPath)
    if (match !== undefined) setForm(previous => ({ ...previous, managedKeyId: match.id, keyPath: match.path }))
  }, [keys, editing, keyTouched, form.managedKeyId, form.authKind, form.keyPath])

  const set = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm(previous => ({ ...previous, [key]: value }))
  }

  const chooseManagedKey = (id: string): void => {
    setKeyTouched(true)
    const selected = keys.find(key => key.id === id)
    setForm(previous => ({
      ...previous,
      managedKeyId: selected?.id ?? '',
      keyPath: selected?.path ?? previous.keyPath,
      passphrase: '',
    }))
  }

  const save = async (): Promise<void> => {
    const alias = form.alias.trim()
    const host = form.host.trim()
    const user = form.user.trim()
    if (alias === '' || host === '' || user === '') {
      setError('Alias, host and user are required.')
      return
    }
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      setError('Port must be an integer between 1 and 65535.')
      return
    }
    if (form.authKind === 'key' && form.keyPath.trim() === '') {
      setError('Choose a managed key or enter a private-key path.')
      return
    }
    const authChanged = editing === null || editing.auth !== form.authKind
    if (form.authKind === 'password' && authChanged && form.password === '') {
      setError('Password auth needs a password.')
      return
    }
    const secretEmpty = form.authKind === 'password' ? form.password === '' : false
    const auth = editing !== null && secretEmpty
      ? undefined
      : form.authKind === 'password'
        ? { kind: 'password' as const, password: form.password }
        : form.authKind === 'key'
          ? {
              kind: 'key' as const,
              keyPath: form.keyPath.trim(),
              passphrase: form.managedKeyId !== '' || form.passphrase === '' ? undefined : form.passphrase,
            }
          : { kind: 'agent' as const, agentPath: form.agentPath.trim() === '' ? undefined : form.agentPath.trim() }
    const payload = {
      host,
      port,
      user,
      auth,
      ...(form.authKind === 'key' && form.managedKeyId !== '' && (editing === null || keyTouched) ? { managedKeyId: form.managedKeyId } : {}),
      proxyJump: splitList(form.proxyJump),
      proxyCommand: form.proxyCommand.trim(),
      forwardAgent: form.forwardAgent,
      description: form.description.trim(),
      environment: form.environment.trim(),
      tags: splitList(form.tags),
      location: form.location.trim(),
    }
    setSaving(true)
    setError(null)
    try {
      const saved = editing !== null
        ? await api.updateHost({ alias: editing.alias, patch: payload })
        : await api.createHost({ ...payload, alias, auth: auth! })
      onSaved(saved.host)
    } catch (cause) {
      setError(errorMessage(cause))
      setSaving(false)
    }
  }

  return (
    <Modal open onOpenChange={value => { if (!value) onClose() }} title={editing !== null ? `Edit ${editing.alias}` : 'Add host'}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Row gap={10}>
            <TextField theme={theme} label="Alias" value={form.alias} onChangeText={value => set('alias', value)} editable={editing === null} hint="Letters, digits, dots, hyphens, underscores." />
            <TextField theme={theme} label="Host" value={form.host} onChangeText={value => set('host', value)} placeholder="server.example.com" />
          </Row>
          <Row gap={10}>
            <TextField theme={theme} label="Port" value={form.port} onChangeText={value => set('port', value)} keyboardType="number-pad" />
            <TextField theme={theme} label="User" value={form.user} onChangeText={value => set('user', value)} placeholder="root" />
          </Row>

          <View style={{ gap: 6 }}>
            <Label theme={theme}>Authentication</Label>
            <Row gap={6}>
              {(['key', 'password', 'agent'] as const).map(kind => (
                <Button key={kind} theme={theme} compact title={kind === 'key' ? 'Key' : kind === 'password' ? 'Password' : 'SSH Agent'} variant={form.authKind === kind ? 'primary' : 'ghost'} onPress={() => set('authKind', kind)} />
              ))}
            </Row>
            {editing !== null && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Leave a password or passphrase empty to keep the stored secret. An empty agent path means auto-detect.</Text>}
          </View>

          {form.authKind === 'key' && (
            <>
              <View style={{ gap: 4 }}>
                <Label theme={theme}>Managed key</Label>
                <Row gap={6}>
                  <Button theme={theme} compact title="Custom path…" variant={form.managedKeyId === '' ? 'primary' : 'ghost'} onPress={() => chooseManagedKey('')} />
                  {keys.map(key => (
                    <Button
                      key={key.id}
                      theme={theme}
                      compact
                      title={key.name}
                      variant={form.managedKeyId === key.id ? 'primary' : 'ghost'}
                      onPress={() => chooseManagedKey(key.id)}
                    />
                  ))}
                </Row>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {form.managedKeyId === '' ? 'Enter a path yourself; an empty passphrase keeps the old value while editing.' : 'The daemon resolves the managed path and passphrase without returning the passphrase to the client.'}
                </Text>
              </View>
              <Row gap={10}>
                <TextField theme={theme} label="Private key path" value={form.keyPath} onChangeText={value => { setKeyTouched(true); set('keyPath', value) }} editable={form.managedKeyId === ''} placeholder="~/.ssh/id_ed25519" />
                <TextField theme={theme} label="Key passphrase" value={form.passphrase} onChangeText={value => set('passphrase', value)} secureTextEntry editable={form.managedKeyId === ''} />
              </Row>
            </>
          )}
          {form.authKind === 'agent' && (
            <TextField theme={theme} label="Agent path" value={form.agentPath} onChangeText={value => set('agentPath', value)} placeholder="SSH_AUTH_SOCK" hint="Empty auto-detects SSH_AUTH_SOCK (or the OpenSSH named pipe on Windows)." />
          )}
          {form.authKind === 'password' && (
            <TextField theme={theme} label="Password" value={form.password} onChangeText={value => set('password', value)} secureTextEntry hint="Stored in plaintext in the daemon-local 0600 host file." />
          )}

          <TextField theme={theme} label="Jump host aliases" value={form.proxyJump} onChangeText={value => set('proxyJump', value)} hint="Comma-separated aliases or [user@]host[:port], chained in order." />
          <TextField theme={theme} label="ProxyCommand" value={form.proxyCommand} onChangeText={value => set('proxyCommand', value)} placeholder="corp-vpn proxy %h %p %r" hint="OpenSSH tokens %h %p %r %n. Empty or none disables it. Cannot be combined with a jump chain." />
          <ToggleRow theme={theme} label="Enable agent forwarding" value={form.forwardAgent} onValueChange={value => set('forwardAgent', value)} hint="Equivalent to ssh -A. The remote can sign with this machine's keys; enable only for trusted hosts." />

          <Row gap={10}>
            <TextField theme={theme} label="Environment" value={form.environment} onChangeText={value => set('environment', value)} placeholder="production" />
            <TextField theme={theme} label="Location" value={form.location} onChangeText={value => set('location', value)} placeholder="dc-1" />
          </Row>
          <TextField theme={theme} label="Description" value={form.description} onChangeText={value => set('description', value)} />
          <TextField theme={theme} label="Tags" value={form.tags} onChangeText={value => set('tags', value)} hint="Comma-separated." />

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
