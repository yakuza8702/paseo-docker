/** Settings for the SSH plugin: agent announcement and connection ceiling. */

import { useSettings, type PluginSurfaceProps } from '@getpaseo/plugin/client'
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  type SettingsInputHandle,
} from '@getpaseo/plugin/client/ui'
import { useRef, useState } from 'react'
import { Text } from 'react-native'
import { sshSettings } from '../shared/settings'
import { Banner, Body, Loading } from './components/ui'

export function SshSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(sshSettings)
  const timeoutRef = useRef<SettingsInputHandle | null>(null)
  const [timeoutError, setTimeoutError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  if (settings.status === 'loading') return <Loading theme={theme} />
  if (settings.status === 'error') return <Banner theme={theme} tone="error">{settings.error}</Banner>
  if (settings.status === 'invalid') return <Banner theme={theme} tone="error">Stored settings are invalid: {settings.error}</Banner>

  const values = settings.values
  const save = async (next: typeof values): Promise<void> => {
    const ok = await settings.save(next, settings.revision)
    setNotice(ok ? 'Saved.' : settings.saveError ?? 'Could not save.')
  }

  const saveTimeout = (): void => {
    const text = timeoutRef.current?.getText().trim() ?? String(values.connectTimeoutMs)
    const value = Number(text)
    if (!Number.isInteger(value) || value < 1000 || value > 600000) {
      setTimeoutError('Use an integer between 1000 and 600000 ms.')
      return
    }
    setTimeoutError(null)
    void save({ ...values, connectTimeoutMs: value })
  }

  return (
    <>
      <SettingsSection title="Agent">
        <SettingsCard>
          <SettingsSwitch
            label="Announce SSH tools to agents"
            hint="Adds a system-prompt section naming ssh_list, ssh_exec, ssh_upload, ssh_download, ssh_tunnel and ssh_cluster. Off by default so prompts stay clean."
            value={values.announceToAgent}
            onValueChange={value => { void save({ ...values, announceToAgent: value }) }}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Connection">
        <SettingsCard>
          <SettingsInput
            ref={timeoutRef}
            label="Connect timeout"
            hint="TCP connect, SSH key exchange and user authentication, in milliseconds. Raise it for slow PAM/LDAP authentication. Remote command timeouts are separate."
            error={timeoutError}
            initialValue={String(values.connectTimeoutMs)}
            onChangeText={() => { /* saved explicitly */ }}
            placeholder="30000"
          />
          <SettingsAction label="Save connect timeout" actionLabel="Save" onPress={saveTimeout} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Storage and security">
        <SettingsCard>
          <SettingsRow label="Host store" hint="Passwords and passphrases are plaintext in a 0600 file in the daemon's Paseo home. The client never receives them back; it can edit the public host fields and key paths.">
            <Text selectable style={{ color: theme.colors.foreground }}>$PASEO_HOME/plugin-paseo-ssh/hosts.json</Text>
          </SettingsRow>
          <SettingsRow label="Tools" hint="Attached to every agent session; hosts must be configured in the SSH screen first.">
            <Body theme={theme}>ssh_list · ssh_exec · ssh_upload · ssh_download · ssh_tunnel · ssh_cluster</Body>
          </SettingsRow>
          <SettingsRow label="Sibling service" hint="The DSH dshSsh cordis service has no Paseo equivalent. Other plugins use these RPCs; there is no cross-plugin injection.">
            <Body theme={theme} muted>RPC only</Body>
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      {notice !== null && <Banner theme={theme} tone={notice === 'Saved.' ? 'ok' : 'error'}>{notice}</Banner>}
    </>
  )
}
