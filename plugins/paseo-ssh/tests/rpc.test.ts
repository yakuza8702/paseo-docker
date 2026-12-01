import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import contribute from '../index.server'
import { encodeChunkFrame } from '../shared/chunks'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server'

type Handler = (input: any, context?: any) => Promise<any> | any
type Hook = (event: any, context?: any) => Promise<any> | any

let server: TestSshServer
let home: string
let handlers: Map<string, Handler>
let hooks: Map<string, Hook>
let settingsListener: ((state: unknown) => void) | undefined
let cleanup: (() => void) | undefined

beforeAll(async () => {
  server = await TestSshServer.start()
  home = mkdtempSync(join(tmpdir(), 'paseo-ssh-rpc-'))
  process.env.PASEO_HOME = home
  handlers = new Map()
  hooks = new Map()
  const fakeServer = {
    registerSettings: () => ({
      read: async () => ({ status: 'ready', revision: '1', values: { announceToAgent: false, connectTimeoutMs: 10_000 } }),
      subscribe: (listener: (state: unknown) => void) => {
        settingsListener = listener
        return () => { settingsListener = undefined }
      },
    }),
    handle: (contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler) },
    addHook: (name: string, handler: Hook) => { hooks.set(name, handler) },
  }
  cleanup = contribute(fakeServer as never)
})

afterAll(async () => {
  cleanup?.()
  await server?.stop()
  rmSync(home, { recursive: true, force: true })
})

function call(name: string, input: unknown): Promise<any> {
  const handler = handlers.get(name)
  if (handler === undefined) throw new Error(`handler ${name} not registered`)
  return Promise.resolve(handler(input))
}

describe('host RPCs', () => {
  it('creates, lists, tests and updates a host', async () => {
    const created = await call('ssh.hosts.create', {
      alias: 'rpc',
      host: '127.0.0.1',
      port: server.port,
      user: TEST_USER,
      auth: { kind: 'password', password: TEST_PASSWORD },
      tags: ['rpc'],
      environment: 'test',
    })
    expect(created.host.alias).toBe('rpc')
    const list = await call('ssh.hosts.list', {})
    expect(list.hosts.some((host: { alias: string }) => host.alias === 'rpc')).toBe(true)
    const test = await call('ssh.hosts.test', { alias: 'rpc' })
    expect(test.ok).toBe(true)
    const updated = await call('ssh.hosts.update', { alias: 'rpc', patch: { description: 'changed' } })
    expect(updated.host.description).toBe('changed')
  })

  it('executes a command and runs a cluster command', async () => {
    const exec = await call('ssh.exec', { alias: 'rpc', command: 'echo hello' })
    expect(exec.stdout).toBe('hello\n')
    const cluster = await call('ssh.cluster', { command: 'echo hello', tags: ['rpc'] })
    expect(cluster.results[0].alias).toBe('rpc')
    expect(cluster.results[0].ok).toBe(true)
  })
})

describe('keys RPCs', () => {
  it('creates and deletes a managed key', async () => {
    const created = await call('ssh.keys.create', { name: 'fixture', path: join(home, 'missing.key') })
    expect(created.key.name).toBe('fixture')
    const list = await call('ssh.keys.list', {})
    expect(list.keys.some((key: { id: string }) => key.id === created.key.id)).toBe(true)
    const deleted = await call('ssh.keys.delete', { id: created.key.id })
    expect(deleted.ok).toBe(true)
  })
})

describe('tunnel RPCs', () => {
  it('starts, lists and stops a tunnel', async () => {
    const started = await call('ssh.tunnel', { action: 'start', alias: 'rpc', remotePort: server.echoPort })
    expect(started.ok).toBe(true)
    const listed = await call('ssh.tunnel', { action: 'list' })
    expect(listed.tunnels.length).toBe(1)
    const stopped = await call('ssh.tunnel', { action: 'stop', tunnelId: started.tunnel.id })
    expect(stopped.ok).toBe(true)
  })
})

describe('transfer RPCs', () => {
  it('uploads a daemon file and downloads a chunked remote file', async () => {
    const local = join(home, 'local.txt')
    writeFileSync(local, 'rpc transfer\n')
    const remote = join(home, 'remote.txt')
    const uploaded = await call('ssh.transfer.upload-daemon', { alias: 'rpc', localPath: local, remotePath: remote })
    expect(uploaded.bytes).toBeGreaterThan(0)

    const begin = await call('ssh.transfer.upload-begin', { alias: 'rpc', remotePath: join(home, 'chunked.txt'), name: 'chunked.txt', totalBytes: 5 })
    const chunk = new TextEncoder().encode('hello')
    const received = await call('ssh.transfer.upload-chunk', encodeChunkFrame(begin.transferId, 0, chunk))
    expect(received.received).toBe(5)
    const committed = await call('ssh.transfer.upload-commit', { transferId: begin.transferId })
    expect(committed.bytes).toBe(5)
    expect(readFileSync(join(home, 'chunked.txt'), 'utf8')).toBe('hello')

    const download = await call('ssh.transfer.download-begin', { alias: 'rpc', remotePath: remote })
    expect(download.size).toBeGreaterThan(0)
    const bytes = await call('ssh.transfer.download-chunk', { transferId: download.transferId, offset: 0, length: 4 * 1024 * 1024 })
    expect(new TextDecoder().decode(bytes)).toBe('rpc transfer\n')
    await call('ssh.transfer.download-end', { transferId: download.transferId })
  })
})

describe('terminal RPCs', () => {
  it('opens, lists and closes a session', async () => {
    const launch = await call('ssh.terminal.open', { alias: 'rpc', cols: 80, rows: 24 })
    expect(launch.sessionId).toBeTruthy()
    expect(launch.command).toBeTruthy()
    const listed = await call('ssh.terminal.list', {})
    expect(listed.sessions.some((session: { id: string }) => session.id === launch.sessionId)).toBe(true)
    const bound = await call('ssh.terminal.bind', { sessionId: launch.sessionId, terminalId: 'term-1', workspaceId: 'ws-1' })
    expect(bound.ok).toBe(true)
    const closed = await call('ssh.terminal.close', { sessionId: launch.sessionId })
    expect(closed.ok).toBe(true)
  })
})

describe('agent hook', () => {
  it('attaches the six tools and keeps the announcement off by default', async () => {
    const hook = hooks.get('agent.open.before')
    expect(hook).toBeDefined()
    const result = await hook!({ request: { tools: [], env: {} } })
    expect(result.tools).toHaveLength(6)
    expect(result.appendSystemPrompt).toBeUndefined()
  })

  it('adds the guidance when the setting is on', async () => {
    settingsListener?.({ status: 'ready', revision: '2', values: { announceToAgent: true, connectTimeoutMs: 10_000 } })
    const hook = hooks.get('agent.open.before')!
    const result = await hook({ request: { tools: [], env: {} } })
    expect(result.appendSystemPrompt.length).toBe(1)
    expect(result.appendSystemPrompt[0]).toContain('ssh_list')
  })
})
