/**
 * Optional end-to-end test against a live Paseo daemon with this plugin
 * installed. It creates a temporary host, opens a Paseo terminal through the
 * plugin's bridge, writes input, captures output, exercises binary RPC chunks,
 * then removes the host.
 *
 * Run with:
 *   PASEO_SSH_E2E=1 PASEO_URL=ws://127.0.0.1:6767/ws npx vitest run tests/e2e.test.ts
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPaseoApi } from '@getpaseo/client'
import { DaemonClient } from '@getpaseo/client/internal/daemon-client'
import { encodeChunkFrame } from '../shared/chunks'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server'

const enabled = process.env.PASEO_SSH_E2E === '1'
const alias = `paseo-ssh-e2e-${Date.now()}`
let server: TestSshServer
let daemon: DaemonClient
let api: ReturnType<typeof createPaseoApi>
let dir: string
let workspaceId = ''

beforeAll(async () => {
  if (!enabled) return
  server = await TestSshServer.start()
  dir = mkdtempSync(join(tmpdir(), 'paseo-ssh-e2e-'))
  daemon = new DaemonClient({
    url: process.env.PASEO_URL ?? 'ws://127.0.0.1:6767/ws',
    clientId: `paseo-ssh-e2e-${Date.now()}`,
    connectTimeoutMs: 10_000,
    reconnect: { enabled: false },
  })
  await daemon.connect()
  api = createPaseoApi(daemon)
  const workspaces = await api.workspaces.list()
  workspaceId = workspaces.entries[0]?.id ?? ''
})

afterAll(async () => {
  if (!enabled) return
  try { await daemon.invokePluginRpc('paseo-ssh', 'ssh.hosts.delete', { alias }) } catch { /* already gone */ }
  await daemon.close().catch(() => undefined)
  await server?.stop()
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(!enabled)('live Paseo daemon', () => {
  it('creates a host and passes a connection test', async () => {
    const created = await daemon.invokePluginRpc('paseo-ssh', 'ssh.hosts.create', {
      alias,
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
      tags: ['e2e'],
      environment: 'e2e',
    }) as { host: { alias: string } }
    expect(created.host.alias).toBe(alias)
    const test = await daemon.invokePluginRpc('paseo-ssh', 'ssh.hosts.test', { alias }) as { ok: boolean }
    expect(test.ok).toBe(true)
  })

  it('opens a Paseo terminal through the bridge and captures input/output', async () => {
    expect(workspaceId).not.toBe('')
    const launch = await daemon.invokePluginRpc('paseo-ssh', 'ssh.terminal.open', { alias, cols: 100, rows: 30 }) as {
      sessionId: string
      command: string
      args: string[]
      cwd: string
      name: string
      cols: number
      rows: number
    }
    const terminal = await api.terminals.create({
      workspaceId,
      cwd: launch.cwd,
      name: launch.name,
      command: launch.command,
      args: launch.args,
      size: { cols: launch.cols, rows: launch.rows },
    })
    try {
      await daemon.invokePluginRpc('paseo-ssh', 'ssh.terminal.bind', { sessionId: launch.sessionId, terminalId: terminal.id, workspaceId })
      terminal.write('e2e-terminal\n')
      let captured = ''
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 100))
        const result = await terminal.capture({ stripAnsi: true })
        captured = JSON.stringify(result)
        if (captured.includes('e2e-terminal')) break
      }
      expect(captured).toContain('e2e-terminal')
    } finally {
      await daemon.invokePluginRpc('paseo-ssh', 'ssh.terminal.close', { sessionId: launch.sessionId }).catch(() => undefined)
      await terminal.kill().catch(() => undefined)
    }
  })

  it('moves binary chunks through plugin RPCs', async () => {
    const local = join(dir, 'daemon.txt')
    writeFileSync(local, 'daemon file\n')
    const remote = join(dir, 'remote.txt')
    const uploaded = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-daemon', { alias, localPath: local, remotePath: remote }) as { bytes: number }
    expect(uploaded.bytes).toBeGreaterThan(0)

    const begin = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-begin', {
      alias,
      remotePath: join(dir, 'chunked.txt'),
      name: 'chunked.txt',
      totalBytes: 5,
    }) as { transferId: string }
    const chunk = new TextEncoder().encode('hello')
    const received = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-chunk', encodeChunkFrame(begin.transferId, 0, chunk)) as { received: number }
    expect(received.received).toBe(5)
    await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-commit', { transferId: begin.transferId })
    expect(readFileSync(join(dir, 'chunked.txt'), 'utf8')).toBe('hello')

    const big = new Uint8Array(4 * 1024 * 1024)
    big.fill(7)
    const bigBegin = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-begin', {
      alias,
      remotePath: join(dir, 'big.bin'),
      name: 'big.bin',
      totalBytes: big.byteLength,
    }) as { transferId: string }
    const bigReceived = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-chunk', encodeChunkFrame(bigBegin.transferId, 0, big)) as { received: number }
    expect(bigReceived.received).toBe(big.byteLength)
    const bigCommitted = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.upload-commit', { transferId: bigBegin.transferId }) as { bytes: number }
    expect(bigCommitted.bytes).toBe(big.byteLength)

    const download = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.download-begin', { alias, remotePath: remote }) as { transferId: string; size: number }
    const bytes = await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.download-chunk', { transferId: download.transferId, offset: 0, length: 1024 }) as Uint8Array
    expect(new TextDecoder().decode(bytes)).toBe('daemon file\n')
    await daemon.invokePluginRpc('paseo-ssh', 'ssh.transfer.download-end', { transferId: download.transferId })
  })
})
