/** Dense Docker settings: basics grid, capability grants, inline targets, host keys. */

import { useRpc, useSettings } from '@getpaseo/plugin/client'
import { copyText } from '@getpaseo/plugin/client/ui'
import { useEffect, useState, type ReactNode } from 'react'
import { Text, View, type DimensionValue } from 'react-native'

import {
  configRpc,
  connectLocalRpc,
  grantRpc,
  hostKeysRemoveRpc,
  probeRpc,
  targetsDeleteRpc,
  targetsSaveRpc,
} from '../shared/contracts'
import { dockerSettings } from '../shared/settings'
import type { DockerConfig, GrantInfo } from './data'
import { Badge, Banner, Btn, Checkbox, Input, Spinner } from './ui'
import type { Theme } from './ui'
import { errorMessage } from './format'

type Auth = 'agent' | 'key' | 'password'
type Kind = 'local' | 'ssh'
type Capability = 'allowMutations' | 'allowExec'
const capabilityLabel = (capability: Capability): string => capability === 'allowExec' ? 'Allow exec' : 'Allow changes'

interface TargetDraft {
  originalName: string
  isNew: boolean
  dirty: boolean
  deleted: boolean
  name: string
  kind: Kind
  book: string
  host: string
  port: string
  username: string
  auth: Auth
  keyPath: string
  password: string
  passphrase: string
  agentForward: boolean
  passwordSet: boolean
  passphraseSet: boolean
}

interface LimitsDraft {
  enabled: boolean
  announceToAgent: boolean
  dockerBin: string
  execTimeoutSec: string
  pollIntervalSec: string
  logTailDefault: string
  maxOutputKb: string
  allowProxyCommand: boolean
}

function targetDraft(target: DockerConfig['targets'][number]): TargetDraft {
  return {
    originalName: target.name,
    isNew: false,
    dirty: false,
    deleted: false,
    name: target.name,
    kind: target.kind,
    book: target.book,
    host: target.host,
    port: String(target.port),
    username: target.username,
    auth: target.auth,
    keyPath: target.keyPath,
    password: '',
    passphrase: '',
    agentForward: target.agentForward,
    passwordSet: target.passwordSet,
    passphraseSet: target.passphraseSet,
  }
}

function emptyTarget(): TargetDraft {
  return { originalName: '', isNew: true, dirty: true, deleted: false, name: '', kind: 'local', book: '', host: '', port: '22', username: '', auth: 'agent', keyPath: '', password: '', passphrase: '', agentForward: false, passwordSet: false, passphraseSet: false }
}

function Section({ theme, title, info, children }: { theme: Theme; title: string; info?: string; children: ReactNode }) {
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10, marginTop: 10, gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: '600' }}>{title}</Text>
        {info === undefined ? null : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>ⓘ</Text>}
      </View>
      {info === undefined ? null : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: -6 }}>{info}</Text>}
      {children}
    </View>
  )
}

function Grid({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 10 }}>{children}</View>
}

function Cell({ label, hint, children, compact, width = '31%' }: { label: string; hint?: string; children: ReactNode; compact: boolean; width?: DimensionValue }) {
  return (
    <View style={{ width: compact ? '100%' : width, minWidth: compact ? 0 : 160, flexGrow: compact ? 0 : 1, gap: 4 }}>
      <Text style={{ color: 'rgba(255,255,255,0.72)', fontSize: 12 }}>{label}</Text>
      {children}
      {hint === undefined ? null : <Text style={{ color: 'rgba(255,255,255,0.48)', fontSize: 11 }}>{hint}</Text>}
    </View>
  )
}

function Field({ theme, value, onChangeText, placeholder, secure = false, editable = true }: { theme: Theme; value: string; onChangeText(text: string): void; placeholder?: string; secure?: boolean; editable?: boolean }) {
  return editable
    ? <Input theme={theme} value={value} onChangeText={onChangeText} placeholder={placeholder} secure={secure} flex={0} />
    : <View style={{ backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 }}><Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{value}</Text></View>
}

export function DockerSettingsScreen({ theme, compact }: { theme: Theme; compact: boolean }) {
  const settings = useSettings(dockerSettings)
  const loadConfig = useRpc(configRpc)
  const saveTarget = useRpc(targetsSaveRpc)
  const deleteTarget = useRpc(targetsDeleteRpc)
  const connectLocal = useRpc(connectLocalRpc)
  const removeHostKey = useRpc(hostKeysRemoveRpc)
  const probe = useRpc(probeRpc)
  const grantCall = useRpc(grantRpc)
  const [config, setConfig] = useState<DockerConfig | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [limits, setLimits] = useState<LimitsDraft>({ enabled: true, announceToAgent: true, dockerBin: 'docker', execTimeoutSec: '30', pollIntervalSec: '5', logTailDefault: '200', maxOutputKb: '512', allowProxyCommand: false })
  const [drafts, setDrafts] = useState<TargetDraft[]>([])
  const [dirtyTargets, setDirtyTargets] = useState(false)
  const [pendingGrant, setPendingGrant] = useState<{ capability: Capability; target?: string; command: string; expiresAt: string } | null>(null)

  const refresh = (force = false): void => {
    loadConfig({}).then(value => {
      const next = value as DockerConfig
      setConfig(next)
      if (force || !dirtyTargets) setDrafts(next.targets.map(targetDraft))
    }).catch(cause => setError(errorMessage(cause)))
  }

  useEffect(refresh, [])

  useEffect(() => {
    if (settings.status !== 'ready') return
    const values = settings.values
    setLimits({
      enabled: values.enabled,
      announceToAgent: values.announceToAgent,
      dockerBin: values.dockerBin,
      execTimeoutSec: String(values.execTimeoutSec),
      pollIntervalSec: String(values.pollIntervalSec),
      logTailDefault: String(values.logTailDefault),
      maxOutputKb: String(values.maxOutputKb),
      allowProxyCommand: values.allowProxyCommand,
    })
  }, [settings.status === 'ready' ? settings.revision : ''])

  useEffect(() => {
    if (pendingGrant === null || settings.status !== 'ready') return
    let cancelled = false
    const timer = setInterval(() => {
      if (Date.now() >= Date.parse(pendingGrant.expiresAt)) {
        setPendingGrant(null)
        setNotice('The grant request expired. Start a new request.')
        return
      }
      grantCall({ capability: pendingGrant.capability, target: pendingGrant.target, action: 'status' }).then((state: any) => {
        if (cancelled) return
        if (state?.granted === true) {
          setPendingGrant(null)
          setNotice(`${capabilityLabel(pendingGrant.capability)} granted for ${pendingGrant.target ?? 'local targets'}.`)
          refresh()
          if (pendingGrant.target === undefined) void settings.save({ ...settings.values, [pendingGrant.capability]: true }, settings.revision)
        }
      }).catch(() => undefined)
    }, 1500)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingGrant, settings.status])

  if (settings.status === 'loading') return <View style={{ padding: 24 }}><Spinner theme={theme} /></View>
  if (settings.status === 'error') return <View style={{ padding: 24 }}><Banner theme={theme} tone="bad">{settings.error}</Banner></View>
  if (settings.status === 'invalid') return <View style={{ padding: 24 }}><Banner theme={theme} tone="bad">Stored settings are invalid: {settings.error}</Banner></View>

  const values = settings.values
  const grantOf = (capability: 'allowMutations' | 'allowExec'): GrantInfo | undefined => config?.grants?.[capability]

  const saveAll = async (): Promise<void> => {
    const execTimeoutSec = Number(limits.execTimeoutSec)
    const pollIntervalSec = Number(limits.pollIntervalSec)
    const logTailDefault = Number(limits.logTailDefault)
    const maxOutputKb = Number(limits.maxOutputKb)
    if (!Number.isInteger(execTimeoutSec) || execTimeoutSec < 1 || execTimeoutSec > 120) { setError('Exec timeout must be 1-120 seconds.'); return }
    if (!Number.isInteger(pollIntervalSec) || pollIntervalSec < 1 || pollIntervalSec > 60) { setError('Poll interval must be 1-60 seconds.'); return }
    if (!Number.isInteger(logTailDefault) || logTailDefault < 1 || logTailDefault > 5000) { setError('Default log rows must be 1-5000.'); return }
    if (!Number.isInteger(maxOutputKb) || maxOutputKb < 1 || maxOutputKb > 8192) { setError('Output limit must be 1-8192 KB.'); return }
    setBusy(true)
    setError(null)
    try {
      const ok = await settings.save({
        ...values,
        enabled: limits.enabled,
        announceToAgent: limits.announceToAgent,
        dockerBin: limits.dockerBin.trim() === '' ? 'docker' : limits.dockerBin.trim(),
        execTimeoutSec,
        pollIntervalSec,
        logTailDefault,
        maxOutputKb,
        allowProxyCommand: limits.allowProxyCommand,
      }, settings.revision)
      if (!ok) throw new Error(settings.saveError ?? 'Could not save settings.')
      for (const draft of drafts) {
        if (draft.deleted && !draft.isNew) {
          await deleteTarget({ name: draft.originalName })
          continue
        }
        if (draft.deleted || draft.name.trim() === '') continue
        if (!draft.isNew && !draft.dirty) continue
        const port = Number(draft.port)
        await saveTarget({
          target: {
            name: draft.isNew ? draft.name.trim() : draft.originalName,
            kind: draft.kind,
            book: draft.book.trim(),
            host: draft.host.trim(),
            port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22,
            username: draft.username.trim(),
            auth: draft.auth,
            keyPath: draft.keyPath.trim(),
            agentForward: draft.agentForward,
            ...(draft.password === '' ? {} : { password: draft.password }),
            ...(draft.passphrase === '' ? {} : { passphrase: draft.passphrase }),
          },
        })
      }
      setDirtyTargets(false)
      setNotice('Saved.')
      refresh(true)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const updateDraft = (index: number, patch: Partial<TargetDraft>): void => {
    setDrafts(previous => previous.map((draft, at) => at === index ? { ...draft, ...patch, dirty: true } : draft))
    setDirtyTargets(true)
  }

  const stageDelete = (index: number): void => {
    const draft = drafts[index]
    if (draft === undefined) return
    if (draft.isNew) {
      setDrafts(previous => previous.filter((_, at) => at !== index))
      return
    }
    setDrafts(previous => previous.map((item, at) => at === index ? { ...item, deleted: !item.deleted } : item))
    setDirtyTargets(true)
  }

  const requestCapability = (capability: Capability, target?: string): void => {
    setError(null)
    grantCall({ capability, target, action: 'begin' }).then((state: any) => {
      if (state?.granted === true) {
        if (target === undefined) void settings.save({ ...values, [capability]: true }, settings.revision)
        refresh()
      } else if (state?.pendingCommand != null) {
        setPendingGrant({ capability, target, command: state.pendingCommand, expiresAt: state.expiresAt ?? '' })
      }
    }).catch(cause => setError(errorMessage(cause)))
  }

  const revoke = (capability: Capability, target?: string): void => {
    grantCall({ capability, target, action: 'revoke' }).then(() => {
      setNotice(`${capabilityLabel(capability)} revoked for ${target ?? 'local targets'}.`)
      if (target === undefined) void settings.save({ ...values, [capability]: false }, settings.revision)
      setPendingGrant(current => current?.capability === capability && current?.target === target ? null : current)
      refresh()
    }).catch(cause => setError(errorMessage(cause)))
  }

  const toggleCapability = (capability: Capability, next: boolean): void => {
    if (next) requestCapability(capability)
    else void settings.save({ ...values, [capability]: false }, settings.revision)
  }

  const grantPrompt = pendingGrant === null ? null : (
    <Section theme={theme} title={`Confirm ${capabilityLabel(pendingGrant.capability)} for ${pendingGrant.target ?? 'local targets'}`}>
      <Text style={{ color: theme.colors.foreground }}>Run this command on the Paseo daemon host to confirm the grant.</Text>
        <Text selectable textBreakStrategy="simple" style={{ color: theme.colors.foreground, fontFamily: 'monospace', fontSize: 11 }}>{pendingGrant.command}</Text>
      <RowChecks theme={theme}>
        <Btn theme={theme} label="Copy command" icon="Copy" compact onPress={() => { copyText(pendingGrant.command).then(() => setNotice('Command copied.')).catch(cause => setError(errorMessage(cause))) }} />
        <Btn theme={theme} label="Close" compact onPress={() => setPendingGrant(null)} />
      </RowChecks>
    </Section>
  )

  return (
    <View style={{ gap: 2 }}>
      {notice === null ? null : <Banner theme={theme} tone="good">{notice}</Banner>}
      {error === null ? null : <Banner theme={theme} tone="bad">{error}</Banner>}

      <Section theme={theme} title="Basics">
        <RowChecks theme={theme}>
          <Checkbox theme={theme} checked={limits.enabled} label="Enable the plugin" onPress={() => setLimits({ ...limits, enabled: !limits.enabled })} />
          <Checkbox theme={theme} checked={limits.announceToAgent} label="Announce capabilities to the agent" onPress={() => setLimits({ ...limits, announceToAgent: !limits.announceToAgent })} />
        </RowChecks>
        <Grid>
          <Cell compact={compact} label="docker CLI" hint={config?.profile === 'dind' ? 'Local uses the deployment CLI. SSH uses docker on the remote host.' : 'docker by default; for podman put podman'}><Field theme={theme} editable={config?.profile !== 'dind'} value={config?.profile === 'dind' ? 'docker' : limits.dockerBin} onChangeText={value => setLimits({ ...limits, dockerBin: value })} /></Cell>
          <Cell compact={compact} label="Stats refresh interval (seconds)"><Field theme={theme} value={limits.pollIntervalSec} onChangeText={value => setLimits({ ...limits, pollIntervalSec: value })} /></Cell>
          <Cell compact={compact} label="Default log rows" hint="Initial value of LINES; adjustable in the log panel"><Field theme={theme} value={limits.logTailDefault} onChangeText={value => setLimits({ ...limits, logTailDefault: value })} /></Cell>
          <Cell compact={compact} label="Output limit (KB)" hint="Byte cap for a single command; live streams are not capped"><Field theme={theme} value={limits.maxOutputKb} onChangeText={value => setLimits({ ...limits, maxOutputKb: value })} /></Cell>
          <Cell compact={compact} label="exec timeout (seconds)"><Field theme={theme} value={limits.execTimeoutSec} onChangeText={value => setLimits({ ...limits, execTimeoutSec: value })} /></Cell>
          <Cell compact={compact} label="On session switch" hint="Paseo persists this panel per workspace tab"><View style={{ backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 }}><Text style={{ color: theme.colors.foreground, fontSize: 12 }}>Persist with workspace tab</Text></View></Cell>
        </Grid>
        <Checkbox theme={theme} checked={limits.allowProxyCommand} label="Allow ProxyCommand for SSH connection-book entries" onPress={() => setLimits({ ...limits, allowProxyCommand: !limits.allowProxyCommand })} />
      </Section>

      <Section theme={theme} title="Local capabilities">
        {config?.profile === 'dind' ? (
          <Banner theme={theme} tone="info">
            {config.localOnly
              ? 'DinD profile: this deployment allows local targets only. The Docker CLI and endpoint are set by the deployment.'
              : 'DinD profile: the dedicated local engine has automatic grants. Each SSH target has its own grants.'}
          </Banner>
        ) : null}
        <View style={{ gap: 8 }}>
          {(['allowMutations', 'allowExec'] as const).map(capability => {
            const grant = grantOf(capability)
            const label = capability === 'allowMutations'
              ? 'Allow changes (start/stop/remove containers, pull / remove / prune images)'
              : 'Allow one-shot exec (panel command box and docker_exec; interactive container access is not gated by it)'
            return (
              <View key={capability} style={{ gap: 4 }}>
                <View style={{ flexDirection: compact ? 'column' : 'row', alignItems: compact ? 'stretch' : 'center', gap: 8 }}>
                  <View style={compact ? undefined : { flex: 1, minWidth: 0 }}>
                    <Checkbox theme={theme} checked={values[capability]} label={label} onPress={() => toggleCapability(capability, !values[capability])} />
                  </View>
                  <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                    <Badge theme={theme} text={grant?.granted === true ? `granted · ${grant.source ?? ''}` : 'not granted'} tone={grant?.granted === true ? 'good' : 'warn'} />
                    {grant?.source === 'file' ? <Btn theme={theme} label="Revoke host grant" variant="danger" compact onPress={() => revoke(capability)} /> : null}
                    {grant?.granted !== true ? <Btn theme={theme} label="Grant" compact onPress={() => requestCapability(capability)} /> : null}
                  </View>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  {grant?.granted === true
                    ? `Granted ${grant.grantedAt === null ? 'by the launch environment' : grant.grantedAt}.`
                    : `Not granted: set ${grant?.envName ?? 'the launch variable'}=1, or run the command provided by Grant.`}
                </Text>
              </View>
            )
          })}
        </View>
        {pendingGrant?.target === undefined ? grantPrompt : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>The Docker socket is equivalent to root on the target host. Only enable these in a trusted environment.</Text>
      </Section>

      <Section theme={theme} title="Targets">
        <View style={{ gap: 8 }}>
          {drafts.map((draft, index) => (
            <View key={`${draft.originalName}:${String(index)}`} style={{ borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 7, gap: 6, position: 'relative', opacity: draft.deleted ? 0.45 : 1 }}>
              {draft.deleted ? <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>Will be deleted on Save</Text> : null}
              <View style={compact ? { alignSelf: 'flex-end' } : { position: 'absolute', right: 9, top: 9, zIndex: 2 }}>
                <Btn theme={theme} label={draft.deleted ? 'Restore' : 'Delete'} variant={draft.deleted ? 'secondary' : 'danger'} compact onPress={() => stageDelete(index)} />
              </View>
              <View style={compact ? undefined : { paddingRight: 86 }}>
              <Grid>
                <Cell compact={compact} label="Name" width="18%"><Field theme={theme} editable={draft.isNew} value={draft.name} onChangeText={value => updateDraft(index, { name: value })} /></Cell>
                <Cell compact={compact} label="Kind" width="13%">
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                    {(['local', 'ssh'] as const)
                      .filter(kind => config?.localOnly !== true || kind === 'local')
                      .map(kind => <Btn key={kind} theme={theme} label={kind === 'local' ? 'Local' : 'SSH host'} compact variant={draft.kind === kind ? 'primary' : 'secondary'} onPress={() => updateDraft(index, { kind })} />)}
                  </View>
                </Cell>
                {draft.kind === 'local' ? <Cell compact={compact} label="Host" width="40%"><Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>docker on the machine running the host</Text></Cell> : (
                  <>
                    <Cell compact={compact} label="Connection book" width="22%"><Field theme={theme} value={draft.book} onChangeText={value => updateDraft(index, { book: value })} placeholder="(optional) paseo-ssh alias" /></Cell>
                    <Cell compact={compact} label="Host" width="16%"><Field theme={theme} value={draft.host} onChangeText={value => updateDraft(index, { host: value })} placeholder="Hostname or IP address" /></Cell>
                    <Cell compact={compact} label="Port" width="8%"><Field theme={theme} value={draft.port} onChangeText={value => updateDraft(index, { port: value })} /></Cell>
                  </>
                )}
              </Grid>
              </View>
              {draft.kind === 'ssh' ? (
                <Grid>
                  <Cell compact={compact} label="Username" width="20%"><Field theme={theme} value={draft.username} onChangeText={value => updateDraft(index, { username: value })} /></Cell>
                  <Cell compact={compact} label="Auth" width="20%">
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 5 }}>
                      {(['agent', 'key', 'password'] as const).map(auth => <Btn key={auth} theme={theme} label={auth === 'agent' ? 'Agent' : auth === 'key' ? 'Key' : 'Password'} compact variant={draft.auth === auth ? 'primary' : 'secondary'} onPress={() => updateDraft(index, { auth })} />)}
                    </View>
                  </Cell>
                  {draft.auth === 'key' ? <Cell compact={compact} label="Key path" width="22%"><Field theme={theme} value={draft.keyPath} onChangeText={value => updateDraft(index, { keyPath: value })} /></Cell> : null}
                  {draft.auth === 'key' ? <Cell compact={compact} label={draft.passphraseSet ? 'Key passphrase (leave empty to keep)' : 'Key passphrase'} width="22%"><Field theme={theme} value={draft.passphrase} onChangeText={value => updateDraft(index, { passphrase: value })} placeholder="env:NAME or literal" secure /></Cell> : null}
                  {draft.auth === 'password' ? <Cell compact={compact} label={draft.passwordSet ? 'Password (leave empty to keep)' : 'Password'} width="27%"><Field theme={theme} value={draft.password} onChangeText={value => updateDraft(index, { password: value })} placeholder="env:NAME or literal" secure /></Cell> : null}
                  <Cell compact={compact} label="Agent forwarding" width="16%"><Checkbox theme={theme} checked={draft.agentForward} label="Forward agent" onPress={() => updateDraft(index, { agentForward: !draft.agentForward })} /></Cell>
                </Grid>
              ) : null}
              {draft.kind === 'ssh' && !draft.isNew && !draft.deleted && !draft.dirty ? (
                <>
                  <RowChecks theme={theme}>
                    {(['allowExec', 'allowMutations'] as const).map(capability => {
                      const enabled = config?.targets.find(target => target.name === draft.originalName)?.capabilities?.[capability] === true
                      return <Checkbox key={capability} theme={theme} checked={enabled} label={capabilityLabel(capability)} onPress={() => enabled ? revoke(capability, draft.originalName) : requestCapability(capability, draft.originalName)} />
                    })}
                  </RowChecks>
                  {pendingGrant?.target === draft.originalName ? grantPrompt : null}
                </>
              ) : null}
            </View>
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
          <Btn theme={theme} label="Add target" icon="Plus" compact onPress={() => { setDrafts(previous => [...previous, emptyTarget()]); setDirtyTargets(true) }} />
          <Btn theme={theme} label="Connect local" compact onPress={() => { setBusy(true); connectLocal({}).then((result: any) => { setNotice(`${result.created ? 'Created' : 'Reused'} ${result.name}. ${result.message}`); refresh() }).catch(cause => setError(errorMessage(cause))).finally(() => setBusy(false)) }} />
          {config?.targets.map(target => <Btn key={target.name} theme={theme} label={`Test ${target.name}`} compact onPress={() => { probe({ target: target.name }).then((result: any) => setNotice(result?.ok === true ? `${target.name}: Docker ${result.serverVersion ?? 'daemon'} is reachable.` : `${target.name}: ${result?.error ?? 'probe failed'}`)).catch(cause => setError(errorMessage(cause))) }} />)}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>For an SSH target, prefer a Paseo SSH connection-book entry; when filling manually, write the password or passphrase as env:NAME (credential reference).</Text>
      </Section>

      <Section theme={theme} title="SSH host key records (TOFU)">
        {(config?.hostKeys ?? []).length === 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>No records.</Text> : (config?.hostKeys ?? []).map(record => (
          <View key={`${record.host}:${String(record.port)}`} style={{ flexDirection: compact ? 'column' : 'row', alignItems: compact ? 'stretch' : 'center', gap: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 7 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, width: compact ? undefined : 130 }}>{record.host}:{String(record.port)}</Text>
            <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: 'monospace', flex: compact ? 0 : 1 }}>{record.fingerprints.join(' / ')}</Text>
            <Btn theme={theme} label="Delete" variant="danger" compact onPress={() => { removeHostKey({ host: record.host, port: record.port }).then(() => { setNotice('Host key record deleted.'); refresh() }).catch(cause => setError(errorMessage(cause))) }} />
          </View>
        ))}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Connections are refused when a fingerprint changes (anti-MITM); delete the record only after you confirm the change.</Text>
      </Section>

      <View style={{ flexDirection: 'row', justifyContent: 'flex-end', borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10, marginTop: 8 }}>
        <Btn theme={theme} label={busy ? 'Saving…' : 'Save'} variant="primary" disabled={busy} onPress={() => { void saveAll() }} />
      </View>
    </View>
  )
}

function RowChecks({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>{children}</View>
}
