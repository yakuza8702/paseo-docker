import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect as netConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SshEngine } from '../server/engine'
import { HostStore } from '../server/store'
import { TerminalManager } from '../server/terminal'
import { TEST_PASSWORD, TEST_USER, TestSshServer } from './helpers/ssh-server'

let server: TestSshServer
let dir: string
let store: HostStore
let engine: SshEngine

beforeAll(async () => {
  server = await TestSshServer.start()
  dir = mkdtempSync(join(tmpdir(), 'paseo-ssh-test-'))
  process.env.PASEO_HOME = dir
  store = new HostStore(join(dir, 'hosts.json'), join(dir, 'ssh_config'))
  store.create({
    alias: 'test',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    tags: ['web', 'prod'],
    environment: 'test',
    description: 'embedded fixture',
  })
  store.create({
    alias: 'other',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    tags: ['web'],
    environment: 'test',
  })
  store.create({
    alias: 'proxy',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    proxyCommand: 'socat - TCP:%h:%p',
    tags: ['proxy'],
  })
  store.create({
    alias: 'jump',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    tags: ['jump'],
  })
  store.create({
    alias: 'jumped',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    proxyJump: ['jump'],
    tags: ['jumped'],
  })
  store.create({
    alias: 'twofa',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: 'wrong-password' },
    tags: ['twofa'],
  })
  store.create({
    alias: 'jumped-address',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    proxyJump: [`${TEST_USER}@127.0.0.1:${server.port}`],
    tags: ['jumped'],
  })
  store.create({
    alias: 'forward',
    host: '127.0.0.1',
    port: server.port,
    user: TEST_USER,
    auth: { kind: 'password', password: TEST_PASSWORD },
    forwardAgent: true,
    tags: ['forward'],
  })
  engine = new SshEngine(store, { connectTimeoutMs: 10_000 })
})

afterAll(async () => {
  engine?.dispose()
  await server?.stop()
  rmSync(dir, { recursive: true, force: true })
})

function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = (): void => {
      if (check()) { resolve(); return }
      if (Date.now() - started > timeoutMs) { reject(new Error('timed out waiting for condition')); return }
      setTimeout(tick, 20)
    }
    tick()
  })
}

describe('exec and pool', () => {
  it('runs a command and captures stdout', async () => {
    const result = await engine.exec('test', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toBe('hello\n')
    expect(result.exitCode).toBe(0)
  })

  it('separates stderr', async () => {
    const result = await engine.exec('test', 'out-and-err')
    expect(result.stdout).toContain('hello out')
    expect(result.stderr).toContain('hello err')
  })

  it('reports a non-zero exit code', async () => {
    const result = await engine.exec('test', 'exit 7')
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(7)
  })

  it('reuses one pooled connection', async () => {
    const before = server.connectCount
    await engine.exec('test', 'true')
    await engine.exec('test', 'true')
    expect(server.connectCount).toBe(before)
  })

  it('rejects an unknown alias', async () => {
    await expect(engine.exec('missing', 'true')).rejects.toThrow(/not found/)
  })
})

describe('transports', () => {
  it('connects through an OpenSSH ProxyCommand', async () => {
    const result = await engine.exec('proxy', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toBe('hello\n')
  })

  it('connects through a ProxyJump chain', async () => {
    const result = await engine.exec('jumped', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toBe('hello\n')
  })

  it('connects through an address-form ProxyJump hop', async () => {
    const result = await engine.exec('jumped-address', 'echo hello')
    expect(result.success).toBe(true)
    expect(result.stdout).toBe('hello\n')
  })

  it('refuses agent forwarding without a local agent endpoint', async () => {
    await expect(engine.exec('forward', 'true')).rejects.toThrow(/agent forwarding is enabled/)
  })
})

describe('cluster', () => {
  it('runs one command on every matched host', async () => {
    const results = await engine.cluster({ command: 'echo hello', tags: ['web'] })
    expect(results.map(result => result.alias).sort()).toEqual(['other', 'test'])
    expect(results.every(result => result.ok)).toBe(true)
  })

  it('requires a selector', async () => {
    await expect(engine.cluster({ command: 'true' })).rejects.toThrow(/requires aliases/)
  })
})

describe('pty', () => {
  it('opens a shell, echoes input and resizes', async () => {
    const shell = await engine.openShell('test', { cols: 80, rows: 24 })
    let output = ''
    shell.onData = data => { output += data.toString('utf8') }
    shell.send('hello\n')
    await waitFor(() => output.includes('hello'))
    shell.resize(100, 40)
    await waitFor(() => server.windowChanges.some(size => size.cols === 100 && size.rows === 40))
    shell.close()
    expect(output).toContain('hello')
  })
})

describe('tunnel', () => {
  it('forwards a local port to the remote echo service', async () => {
    const tunnel = await engine.startTunnel('test', { remotePort: server.echoPort, remoteHost: '127.0.0.1' })
    expect(tunnel.state).toBe('forwarding')
    const socket: Socket = netConnect(tunnel.localPort, '127.0.0.1')
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
    socket.write('ping')
    const reply = await new Promise<string>((resolve, reject) => {
      socket.once('data', chunk => resolve(chunk.toString('utf8')))
      socket.once('error', reject)
    })
    expect(reply).toBe('ping')
    socket.destroy()
    expect(engine.stopTunnel(tunnel.id)).toBe(true)
  })
})

describe('sftp', () => {
  it('uploads, lists and downloads a file', async () => {
    const local = join(dir, 'local.txt')
    writeFileSync(local, 'sftp payload\n')
    const remoteDir = join(dir, 'remote')
    const remote = join(remoteDir, 'remote.txt')
    const outcome = await engine.upload('test', local, remote, false)
    expect(outcome.bytes).toBeGreaterThan(0)
    const entries = await engine.ls('test', remoteDir)
    expect(entries.some(entry => entry.name === 'remote.txt')).toBe(true)
    const back = join(dir, 'back.txt')
    const downloaded = await engine.download('test', remote, back)
    expect(downloaded.bytes).toBe(outcome.bytes)
    expect(readFileSync(back, 'utf8')).toBe('sftp payload\n')
  })

  it('uploads a directory tree recursively', async () => {
    const root = join(dir, 'tree')
    mkdirSync(join(root, 'nested'), { recursive: true })
    writeFileSync(join(root, 'a.txt'), 'a')
    writeFileSync(join(root, 'nested', 'b.txt'), 'b')
    const remote = join(dir, 'tree-remote')
    const outcome = await engine.upload('test', root, remote, true)
    expect(outcome.files).toBe(2)
    expect(readFileSync(join(remote, 'nested', 'b.txt'), 'utf8')).toBe('b')
  })
})

describe('terminal bridge', () => {
  it('answers keyboard-interactive 2FA in-band', async () => {
    server.keyboardInteractiveCode = '123456'
    const terminals = new TerminalManager(engine)
    try {
      const launch = await terminals.open('twofa', 80, 24)
      const port = Number(launch.args[1])
      const token = readFileSync(launch.args[2]!, 'utf8').trim()
      const socket = netConnect(port, '127.0.0.1')
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
      let text = ''
      let pending = Buffer.alloc(0)
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk])
        while (pending.length >= 5) {
          const type = pending[0]
          const length = pending.readUInt32BE(1)
          if (pending.length < 5 + length) return
          const payload = pending.subarray(5, 5 + length)
          pending = pending.subarray(5 + length)
          if (type === 2) text += payload.toString('utf8')
        }
      })
      const frame = (type: number, payload: Buffer): Buffer => {
        const header = Buffer.alloc(5)
        header[0] = type
        header.writeUInt32BE(payload.length, 1)
        return Buffer.concat([header, payload])
      }
      socket.write(frame(4, Buffer.from(JSON.stringify({ token, cols: 80, rows: 24 }))))
      await waitFor(() => text.includes('Verification code'))
      socket.write(frame(0, Buffer.from('123456\n')))
      await waitFor(() => terminals.list().some(session => session.id === launch.sessionId && session.status === 'open'))
      socket.write(frame(0, Buffer.from('twofa ok\n')))
      await waitFor(() => text.includes('twofa ok'))
      socket.destroy()
    } finally {
      server.keyboardInteractiveCode = undefined
      terminals.dispose()
    }
  })

  it('bridges a PTY over the loopback protocol', async () => {
    const terminals = new TerminalManager(engine)
    try {
      const launch = await terminals.open('test', 80, 24)
      const port = Number(launch.args[1])
      const token = readFileSync(launch.args[2]!, 'utf8').trim()
      const socket = netConnect(port, '127.0.0.1')
      await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
      const output: Buffer[] = []
      let pending = Buffer.alloc(0)
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk])
        while (pending.length >= 5) {
          const type = pending[0]
          const length = pending.readUInt32BE(1)
          if (pending.length < 5 + length) return
          const payload = pending.subarray(5, 5 + length)
          pending = pending.subarray(5 + length)
          if (type === 2) output.push(Buffer.from(payload))
        }
      })
      const frame = (type: number, payload: Buffer): Buffer => {
        const header = Buffer.alloc(5)
        header[0] = type
        header.writeUInt32BE(payload.length, 1)
        return Buffer.concat([header, payload])
      }
      socket.write(frame(4, Buffer.from(JSON.stringify({ token, cols: 80, rows: 24 }))))
      socket.write(frame(0, Buffer.from('bridge hello\n')))
      await waitFor(() => Buffer.concat(output).toString('utf8').includes('bridge hello'))
      socket.write(frame(1, Buffer.from(JSON.stringify({ cols: 120, rows: 50 }))))
      await waitFor(() => server.windowChanges.some(size => size.cols === 120 && size.rows === 50))
      expect(terminals.list().some(session => session.id === launch.sessionId)).toBe(true)
      socket.destroy()
      terminals.dispose()
    } finally {
      terminals.dispose()
    }
  })
})

describe('store', () => {
  it('imports Host blocks from ssh_config', () => {
    const config = join(dir, 'ssh_config')
    writeFileSync(config, [
      'Host alpha',
      '  HostName 127.0.0.1',
      '  User tester',
      `  Port ${server.port}`,
      '  ForwardAgent yes',
      'Host *.wild',
      '  HostName wild',
      'Host beta',
      '  HostName 127.0.0.1',
      '  ProxyCommand none',
    ].join('\n'))
    const result = store.importFromSshConfig()
    expect(result.added).toBeGreaterThanOrEqual(2)
    expect(store.find('alpha')?.forwardAgent).toBe(true)
    expect(result.skippedBlocks.some(block => block.reason === 'wildcard')).toBe(true)
  })
})
