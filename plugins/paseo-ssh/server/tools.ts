/**
 * Six agent tools, attached to every Paseo agent by `agent.open.before`.
 * They read the same host store and drive the same engine as the SSH screen.
 */

import { defineAgentTool } from '@getpaseo/plugin/server'
import { z } from 'zod'
import type { ClusterResult, ExecResult, SshAuthKind, SshHostSummary, TunnelInfo } from '../shared/protocol'
import type { SshEngine } from './engine'
import { hasClusterSelector } from './engine/cluster'

/** One host row for the agent surface. ProxyCommand is reduced to a boolean. */
export interface AgentHostRow {
  alias: string
  host: string
  port: number
  user: string
  auth: SshAuthKind
  keyReady: boolean
  proxyJump: string[]
  proxyCommandConfigured: boolean
  forwardAgent: boolean
  description?: string
  environment?: string
  tags: string[]
  location?: string
  createdAt: number
  updatedAt: number
}

/** Project one summary onto the agent-facing row shape. */
export function toAgentHostRow(host: SshHostSummary): AgentHostRow {
  const { proxyCommand, ...rest } = host
  return { ...rest, proxyCommandConfigured: proxyCommand !== undefined }
}

function renderHosts(hosts: AgentHostRow[]): string {
  if (hosts.length === 0) return 'no hosts configured'
  const rows = hosts.map(host => [
    host.alias,
    host.host,
    String(host.port),
    host.user,
    host.auth,
    host.proxyJump.length > 0 ? 'jump:' + host.proxyJump.join(',') : host.proxyCommandConfigured ? 'proxy-command' : '-',
    host.forwardAgent ? 'yes' : '-',
    host.environment ?? '-',
    host.tags.length > 0 ? host.tags.join(',') : '-',
    host.description ?? '',
  ].join(' | '))
  return ['alias | host | port | user | auth | proxy | forward | environment | tags | description', '--- | --- | --- | --- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

function renderExec(result: ExecResult): string {
  const marker = result.timedOut ? '[timed out]' : `[exit code: ${result.exitCode ?? 'null'}]`
  const parts = [marker]
  if (result.stdout !== '') parts.push('stdout:\n' + result.stdout)
  if (result.stderr !== '') parts.push('stderr:\n' + result.stderr)
  if (result.error !== undefined) parts.push('error: ' + result.error)
  parts.push(`duration: ${result.durationMs} ms`)
  return parts.join('\n')
}

function renderCluster(results: ClusterResult[]): string {
  if (results.length === 0) return 'no hosts matched'
  return results.map(result => {
    const status = result.ok ? 'ok' : result.timedOut === true ? 'timed out' : 'failed'
    const tail = result.error !== undefined ? ' (' + result.error + ')' : ''
    return `${result.alias}: ${status} [exit code: ${result.exitCode ?? 'null'}]${tail}`
  }).join('\n')
}

function renderTunnel(tunnel: TunnelInfo): string {
  return `${tunnel.id} ${tunnel.alias} 127.0.0.1:${tunnel.localPort} -> ${tunnel.remoteHost}:${tunnel.remotePort} [${tunnel.state}]`
}

/** Build the six tools for one engine. */
export function createSshTools(engine: SshEngine) {
  const sshList = defineAgentTool({
    name: 'ssh_list',
    title: 'List SSH hosts',
    description: 'List configured SSH hosts (alias, host, user, auth, agent forwarding, environment, tags, description). Use ssh_exec and the other ssh_* tools with the alias. Hosts must be configured by the user in the Paseo SSH screen first.',
    input: z.object({
      query: z.string().optional().describe('Optional fuzzy match against alias, description, host, and tags.'),
    }),
    async execute({ query }) {
      const hosts = engine.list(query).map(toAgentHostRow)
      return { text: renderHosts(hosts), structuredContent: { hosts } }
    },
  })

  const sshExec = defineAgentTool({
    name: 'ssh_exec',
    title: 'Run a remote command',
    description: 'Execute a shell command on a REMOTE SSH host by alias. The command runs on the remote host, never on the Paseo daemon machine. For commands on this machine use the local shell tools. Prefer combining independent read-only queries into one command.',
    input: z.object({
      alias: z.string().min(1).describe('Host alias from ssh_list.'),
      command: z.string().min(1).describe('The shell command to run remotely.'),
      timeoutMs: z.number().int().positive().optional().describe('Remote command timeout in milliseconds (default 60000); it starts after the connection is ready. The connection/authentication ceiling is the plugin connectTimeoutMs setting.'),
    }),
    async execute({ alias, command, timeoutMs }, context) {
      try {
        const result = await engine.exec(alias, command, timeoutMs, context.signal)
        return { text: renderExec(result), structuredContent: result }
      } catch (error) {
        const result: ExecResult = {
          success: false,
          exitCode: null,
          timedOut: false,
          stdout: '',
          stderr: '',
          durationMs: 0,
          error: error instanceof Error ? error.message : String(error),
        }
        return { text: renderExec(result), structuredContent: result, isError: true }
      }
    },
  })

  const sshUpload = defineAgentTool({
    name: 'ssh_upload',
    title: 'Upload to a remote host',
    description: 'Transfer a file FROM the Paseo daemon machine TO a remote SSH host. Use this only when the file must be copied to the remote host. Files that stay on the daemon are handled with the local file tools, not ssh_upload. The source is a daemon-local path, not a client device path.',
    input: z.object({
      alias: z.string().min(1).describe('Host alias from ssh_list.'),
      localPath: z.string().min(1).describe('Absolute path of the source file on the Paseo daemon machine — not a path on the remote host.'),
      remotePath: z.string().min(1).describe('Absolute destination path on the remote SSH host (parent dirs are created).'),
    }),
    async execute({ alias, localPath, remotePath }) {
      try {
        const outcome = await engine.upload(alias, localPath, remotePath, false)
        return { text: `uploaded ${outcome.files} file(s), ${outcome.bytes} bytes`, structuredContent: { ok: true, transferredBytes: outcome.bytes, files: outcome.files } }
      } catch (error) {
        return { text: `upload failed: ${error instanceof Error ? error.message : String(error)}`, structuredContent: { ok: false }, isError: true }
      }
    },
  })

  const sshDownload = defineAgentTool({
    name: 'ssh_download',
    title: 'Download from a remote host',
    description: 'Copy a remote FILE from a configured SSH host to the Paseo daemon machine. Use this only when the source is on the remote host; files already on the daemon are read with the local file tools, not ssh_download. Directory download is not supported — download files individually. The destination is a daemon-local path, not a client device path.',
    input: z.object({
      alias: z.string().min(1).describe('Host alias from ssh_list.'),
      remotePath: z.string().min(1).describe('Absolute path of the source file on the remote SSH host.'),
      localPath: z.string().min(1).describe('Absolute destination path on the Paseo daemon machine.'),
    }),
    async execute({ alias, remotePath, localPath }) {
      try {
        const outcome = await engine.download(alias, remotePath, localPath)
        return { text: `downloaded ${outcome.bytes} bytes`, structuredContent: { ok: true, bytes: outcome.bytes } }
      } catch (error) {
        return { text: `download failed: ${error instanceof Error ? error.message : String(error)}`, structuredContent: { ok: false }, isError: true }
      }
    },
  })

  const sshTunnel = defineAgentTool({
    name: 'ssh_tunnel',
    title: 'Manage SSH tunnels',
    description: 'Manage local port-forward tunnels to a configured SSH host. Start a tunnel to reach a remote internal service (database, web UI, API) through 127.0.0.1 on the Paseo daemon machine.',
    input: z.object({
      action: z.enum(['start', 'list', 'stop', 'stop-all']).describe('start / list / stop / stop-all.'),
      alias: z.string().optional().describe('Host alias (required for start, optional for stop-all).'),
      remotePort: z.number().int().min(1).max(65535).optional().describe('Port on the remote side (required for start).'),
      remoteHost: z.string().optional().describe('Remote host to forward to (default 127.0.0.1 — the server itself).'),
      localPort: z.number().int().min(1).max(65535).optional().describe('Local listening port (default: auto-assigned).'),
      tunnelId: z.string().optional().describe('Tunnel id (required for stop).'),
    }),
    async execute(args) {
      if (args.action === 'list') {
        const tunnels = engine.listTunnels()
        return { text: tunnels.length === 0 ? 'no active tunnels' : tunnels.map(renderTunnel).join('\n'), structuredContent: { ok: true, tunnels } }
      }
      if (args.action === 'start') {
        if (args.alias === undefined || args.remotePort === undefined) throw new Error('alias and remotePort are required for start')
        try {
          const tunnel = await engine.startTunnel(args.alias, {
            remotePort: args.remotePort,
            remoteHost: args.remoteHost,
            localPort: args.localPort,
          })
          if (tunnel.state === 'failed') {
            return { text: `tunnel failed: ${tunnel.error ?? 'unknown error'}`, structuredContent: { ok: false, tunnel }, isError: true }
          }
          return { text: `tunnel started: ${renderTunnel(tunnel)}`, structuredContent: { ok: true, tunnel } }
        } catch (error) {
          return { text: `tunnel failed: ${error instanceof Error ? error.message : String(error)}`, structuredContent: { ok: false }, isError: true }
        }
      }
      if (args.action === 'stop') {
        if (args.tunnelId === undefined) throw new Error('tunnelId is required for stop')
        const stopped = engine.stopTunnel(args.tunnelId)
        return stopped
          ? { text: 'stopped 1 tunnel(s)', structuredContent: { ok: true, stopped: 1 } }
          : { text: `tunnel '${args.tunnelId}' not found`, structuredContent: { ok: false, stopped: 0 }, isError: true }
      }
      const stopped = engine.stopAllTunnels(args.alias)
      return { text: `stopped ${stopped} tunnel(s)`, structuredContent: { ok: true, stopped } }
    },
  })

  const sshCluster = defineAgentTool({
    name: 'ssh_cluster',
    title: 'Run a cluster command',
    description: 'Run one command concurrently across selected SSH hosts; at least one aliases, environment, or tags filter is required.',
    input: z.object({
      command: z.string().min(1).describe('The shell command to run on every matched host.'),
      aliases: z.array(z.string()).optional().describe('Optional alias filter; at least one of aliases, environment, or tags is required.'),
      environment: z.string().optional().describe('Optional environment filter; at least one selector is required.'),
      tags: z.array(z.string()).optional().describe('Optional ALL-tags filter; at least one selector is required.'),
      timeoutMs: z.number().int().positive().optional().describe('Per-host command timeout in milliseconds (default 60000); it does not extend the connection/authentication ceiling.'),
      maxWorkers: z.number().int().positive().optional().describe('Concurrency cap (default 8).'),
    }),
    async execute(args, context) {
      if (!hasClusterSelector(args)) throw new Error('ssh_cluster requires aliases, environment, or tags to limit the target set')
      const results = await engine.cluster({ ...args, signal: context.signal })
      return { text: renderCluster(results), structuredContent: { results } }
    },
  })

  return [sshList, sshExec, sshUpload, sshDownload, sshTunnel, sshCluster]
}
