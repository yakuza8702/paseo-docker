/**
 * SSH — Paseo plugin (daemon half).
 *
 * WHAT THIS REPLACES
 * ------------------
 * The DSH plugin mounted `/api/dsh-ssh/*` routes, a WebSocket terminal
 * upgrade, global tools, a system-prompt section and the `dshSsh` cordis
 * service. Paseo has none of those:
 *
 *   DSH HTTP routes             -> server.handle(<defineRpc>)
 *   DSH terminal WebSocket      -> Paseo terminal tab + daemon PTY bridge
 *   DSH ctx.tools.register      -> defineAgentTool + agent.open.before
 *   DSH systemPrompt.section    -> agent.open.before appendSystemPrompt
 *   DSH ctx.provide('dshSsh')   -> RPCs (no cross-plugin service registry)
 *
 * The engine (pool, jump hosts, ProxyCommand, auth, exec, PTY, SFTP, tunnels,
 * cluster) is ported to this daemon subprocess. Host secrets never cross to
 * the client except the fields the host form must edit.
 */

import type { PluginServerContext } from '@getpaseo/plugin/server'

import {
  clusterRpc,
  execRpc,
  hostsCreateRpc,
  hostsDeleteRpc,
  hostsImportDshRpc,
  hostsImportRpc,
  hostsListRpc,
  hostsTestRpc,
  hostsUpdateRpc,
  keysCreateRpc,
  keysDeleteRpc,
  keysListRpc,
  keysUpdateRpc,
  lsRpc,
  terminalBindRpc,
  terminalCloseRpc,
  terminalListRpc,
  terminalOpenRpc,
  terminalWatch,
  transferDownloadBeginRpc,
  transferDownloadChunkRpc,
  transferDownloadDaemonRpc,
  transferDownloadEndRpc,
  transferUploadAbortRpc,
  transferUploadBeginRpc,
  transferUploadChunkRpc,
  transferUploadCommitRpc,
  transferUploadDaemonRpc,
  transferWatch,
  tunnelRpc,
} from './shared/contracts'
import { sshSettings, terminalSettings, type SshSettings } from './shared/settings'
import { SshEngine } from './server/engine'
import { HostStore } from './server/store'
import { createSshTools } from './server/tools'
import { TerminalManager } from './server/terminal'
import { TransferManager } from './server/transfers'

/** Model-facing announcement (only when the user enables it). */
const SSH_GUIDANCE = [
  'The Paseo SSH plugin is installed on this host: open the "SSH" sidebar item for host inventory, keys, terminals, transfers, tunnels and cluster runs.',
  'Capabilities: hosts are stored on the daemon (importable from ~/.ssh/config) and shared by the screen and the six tools; a persistent ssh2 pool reuses connections and closes idle ones after 30 minutes; ssh_list lists hosts, ssh_exec runs a remote command, ssh_upload/ssh_download move files between the daemon and a remote host, ssh_tunnel opens a local 127.0.0.1 port-forward, and ssh_cluster runs one command across hosts selected by aliases/environment/tags.',
  'Auth: key, password or ssh-agent, optional passphrase, ProxyJump chains (alias or [user@]host[:port]) and OpenSSH ProxyCommand. Agent forwarding is opt-in per host.',
  'Limits: the user must configure a host in the SSH screen before an agent can use it. Passwords and passphrases are plaintext in a 0600 daemon-local file. Remote output is returned verbatim and may contain secrets. Reconnects may replay a non-idempotent command. Confirm destructive commands and transfers before running them.',
  'Path rule: the daemon machine and the remote host are different filesystems. Use local shell/file tools for daemon paths; use ssh_* tools only for remote paths. ssh_upload source and ssh_download destination are daemon-local paths, never client-device paths.',
  'When the user says SSH, remote server, server operations, jump host, tunnel, deploy, upload or download, this plugin is what they mean.',
].join(' ')

/** Read a settings snapshot without letting an invalid document break startup. */
function valuesOf(state: unknown): SshSettings {
  const candidate = state as { status?: string; values?: Partial<SshSettings> } | null
  if (candidate?.status === 'ready' && candidate.values) {
    return { announceToAgent: candidate.values.announceToAgent === true, connectTimeoutMs: candidate.values.connectTimeoutMs ?? 30000 }
  }
  return { announceToAgent: false, connectTimeoutMs: 30000 }
}

export default function contribute(server: PluginServerContext) {
  const store = new HostStore()
  const engine = new SshEngine(store)
  const terminals = new TerminalManager(engine)
  const transfers = new TransferManager(engine)
  const tools = createSshTools(engine)

  const settings = server.registerSettings(sshSettings)
  // The client stores its terminal-workspace preference here; registration is
  // what creates the settings.terminal.* RPCs the hook calls.
  server.registerSettings(terminalSettings)
  let current = valuesOf(undefined)
  const applySettings = (state: unknown): void => {
    current = valuesOf(state)
    engine.setConnectTimeout(current.connectTimeoutMs)
  }
  void settings.read().then(applySettings).catch(() => undefined)
  const stopSettings = settings.subscribe(applySettings)

  /* ---------------------------------------------------------------- tools */

  server.addHook('agent.open.before', async ({ request }) => {
    const append = current.announceToAgent
      ? [...(request.appendSystemPrompt ?? []), SSH_GUIDANCE]
      : request.appendSystemPrompt
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(append !== undefined ? { appendSystemPrompt: append } : {}),
    }
  })

  /* ---------------------------------------------------------------- hosts */

  server.handle(hostsListRpc, async ({ query }) => ({
    hosts: store.list(query).map(entry => store.summarizePanel(entry)),
  }))

  server.handle(hostsCreateRpc, async (input) => {
    const entry = store.create(store.resolveManagedKey(input))
    return { host: store.summarizePanel(entry) }
  })

  server.handle(hostsUpdateRpc, async ({ alias, patch }) => {
    const resolved = store.resolveManagedKey(patch)
    const entry = store.update(alias, resolved)
    const connectionKeys = ['host', 'port', 'user', 'auth', 'proxyJump', 'proxyCommand', 'forwardAgent']
    if (connectionKeys.some(key => (resolved as Record<string, unknown>)[key] !== undefined)) {
      engine.dropAlias(alias)
    }
    return { host: store.summarizePanel(entry) }
  })

  server.handle(hostsDeleteRpc, async ({ alias }) => {
    engine.dropAlias(alias)
    store.delete(alias)
    return { ok: true }
  })

  server.handle(hostsTestRpc, async ({ alias }) => engine.test(alias))

  server.handle(hostsImportRpc, async () => store.importFromSshConfig())

  server.handle(hostsImportDshRpc, async () => store.importFromDshStore())

  /* ----------------------------------------------------------------- keys */

  server.handle(keysListRpc, async () => ({ keys: store.listKeys() }))

  server.handle(keysCreateRpc, async (input) => ({ key: store.createKey(input) }))

  server.handle(keysUpdateRpc, async ({ id, patch }) => ({ key: store.updateKey(id, patch) }))

  server.handle(keysDeleteRpc, async ({ id }) => {
    store.deleteKey(id)
    return { ok: true }
  })

  /* ------------------------------------------------------------ operations */

  server.handle(execRpc, async ({ alias, command, timeoutMs }) => engine.exec(alias, command, timeoutMs))

  server.handle(clusterRpc, async input => ({ results: await engine.cluster(input) }))

  server.handle(lsRpc, async ({ alias, path }) => ({ entries: await engine.ls(alias, path) }))

  server.handle(tunnelRpc, async input => {
    if (input.action === 'list') {
      return { ok: true, tunnels: engine.listTunnels() }
    }
    if (input.action === 'start') {
      if (input.alias === undefined || input.remotePort === undefined) {
        return { ok: false, error: 'alias and remotePort are required for start' }
      }
      try {
        const tunnel = await engine.startTunnel(input.alias, {
          remotePort: input.remotePort,
          remoteHost: input.remoteHost,
          localPort: input.localPort,
        })
        return { ok: tunnel.state !== 'failed', tunnel }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    if (input.action === 'stop') {
      if (input.tunnelId === undefined) return { ok: false, error: 'tunnelId is required for stop' }
      const stopped = engine.stopTunnel(input.tunnelId)
      return stopped ? { ok: true, stopped: 1 } : { ok: false, stopped: 0, error: `tunnel '${input.tunnelId}' not found` }
    }
    return { ok: true, stopped: engine.stopAllTunnels(input.alias) }
  })

  /* ------------------------------------------------------------- transfers */

  server.handle(transferUploadDaemonRpc, async ({ alias, localPath, remotePath, recursive }) => (
    transfers.uploadDaemon(alias, localPath, remotePath, recursive === true)
  ))

  server.handle(transferDownloadDaemonRpc, async ({ alias, remotePath, localPath }) => (
    transfers.downloadDaemon(alias, remotePath, localPath)
  ))

  server.handle(transferUploadBeginRpc, async ({ alias, remotePath, name, totalBytes }) => (
    transfers.beginUpload(alias, remotePath, name, totalBytes)
  ))

  server.handle(transferUploadChunkRpc, async frame => ({ received: transfers.writeChunk(frame) }))

  server.handle(transferUploadCommitRpc, async ({ transferId }) => transfers.commitUpload(transferId))

  server.handle(transferUploadAbortRpc, async ({ transferId }) => ({ ok: transfers.abortUpload(transferId) }))

  server.handle(transferDownloadBeginRpc, async ({ alias, remotePath }) => transfers.beginDownload(alias, remotePath))

  server.handle(transferDownloadChunkRpc, async ({ transferId, offset, length }) => (
    transfers.readDownloadChunk(transferId, offset, length)
  ))

  server.handle(transferDownloadEndRpc, async ({ transferId }) => ({ ok: transfers.endDownload(transferId) }))

  server.handle(transferWatch, ({ transferId }, { push, signal }) => {
    const stop = transfers.subscribe(transferId, event => { void push(event).catch(() => undefined) })
    signal.addEventListener('abort', stop, { once: true })
  })

  /* -------------------------------------------------------------- terminal */

  server.handle(terminalOpenRpc, async ({ alias, cols, rows }) => terminals.open(alias, cols ?? 80, rows ?? 24))

  server.handle(terminalBindRpc, async ({ sessionId, terminalId, workspaceId }) => (
    { ok: terminals.bind(sessionId, terminalId, workspaceId) }
  ))

  server.handle(terminalListRpc, async () => ({ sessions: terminals.list() }))

  server.handle(terminalCloseRpc, async ({ sessionId }) => ({ ok: terminals.close(sessionId) }))

  server.handle(terminalWatch, (_input, { push, signal }) => {
    const send = (): void => { void push({ sessions: terminals.list() }).catch(() => undefined) }
    const stop = terminals.onChange(send)
    signal.addEventListener('abort', stop, { once: true })
    send()
  })

  return () => {
    stopSettings()
    terminals.dispose()
    transfers.dispose()
    engine.dispose()
  }
}
