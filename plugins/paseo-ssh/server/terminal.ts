/**
 * SSH PTY sessions bridged to Paseo's own terminal tab.
 *
 * The DSH plugin rendered an xterm.js view in the browser. Paseo clients run
 * React Native (including iOS/Android) and plugin code may not import xterm or
 * DOM APIs, so the SSH shell is exposed to Paseo's terminal tab instead. A tiny
 * Node bridge process, started by the terminal, connects to a loopback socket
 * owned by this plugin and pipes bytes plus resize frames. Paseo's terminal
 * provides ANSI rendering, input, resize, scrollback and mobile keyboards.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server as NetServer, type Socket } from 'node:net'
import { join } from 'node:path'
import type { TerminalLaunch, TerminalSessionInfo } from '../shared/protocol'
import type { SshEngine } from './engine'
import type { KeyboardInteractiveHandler } from './engine/connection-pool'
import type { ShellSession } from './engine/pty'
import { pluginDataDir, paseoHome } from './paseo-home'

/** Output retained while no bridge is connected (bytes). */
const MAX_BUFFER_BYTES = 256 * 1024
/** Input accepted before the SSH shell is ready (bytes). */
const MAX_INPUT_BYTES = 64 * 1024
/** Exited sessions stay listed this long so the screen can show the outcome. */
const EXIT_GRACE_MS = 5 * 60_000

const FRAME_INPUT = 0
const FRAME_RESIZE = 1
const FRAME_OUTPUT = 2
const FRAME_EXIT = 3
const FRAME_HELLO = 4
const MAX_FRAME_BYTES = 8 * 1024 * 1024

interface PendingAuth {
  name: string
  instructions: string
  prompts: Array<{ prompt: string; echo: boolean }>
  responses: string[]
  index: number
  buffer: string
  finish: (responses: string[]) => void
}

interface Session {
  info: TerminalSessionInfo
  shell?: ShellSession
  server: NetServer
  port: number
  token: string
  tokenPath: string
  socket?: Socket
  output: Buffer[]
  outputBytes: number
  input: string[]
  inputBytes: number
  pendingAuth?: PendingAuth
  purgeTimer?: ReturnType<typeof setTimeout>
  closed: boolean
}

function frame(type: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(5)
  header[0] = type
  header.writeUInt32BE(payload.byteLength, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

function frameText(type: number, text: string): Buffer {
  return frame(type, Buffer.from(text, 'utf8'))
}

/** The bridge script written beside the host store. */
const BRIDGE_SCRIPT = String.raw`'use strict'
const fs = require('fs')
const net = require('net')
const [portText, tokenPath, colsText, rowsText] = process.argv.slice(2)
const token = fs.readFileSync(tokenPath, 'utf8').trim()
const port = Number(portText)
const cols = Number(colsText) || 80
const rows = Number(rowsText) || 24
function frame(type, payload) {
  const header = Buffer.alloc(5)
  header[0] = type
  header.writeUInt32BE(payload.length, 1)
  return Buffer.concat([header, payload])
}
function write(payload) {
  try { process.stdout.write(payload) } catch { /* terminal gone */ }
}
const socket = net.connect(port, '127.0.0.1')
let connected = false
socket.setNoDelay(true)
socket.on('connect', () => {
  connected = true
  socket.write(frame(4, Buffer.from(JSON.stringify({ token, cols, rows }))))
  try { if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true) } catch { /* not a TTY */ }
  process.stdin.on('data', data => { try { socket.write(frame(0, data)) } catch { /* closed */ } })
  process.stdin.on('end', () => { try { socket.end() } catch { /* closed */ } })
  process.stdin.resume()
  process.on('SIGWINCH', () => {
    const c = process.stdout.columns || cols
    const r = process.stdout.rows || rows
    try { socket.write(frame(1, Buffer.from(JSON.stringify({ cols: c, rows: r })))) } catch { /* closed */ }
  })
})
let pending = Buffer.alloc(0)
socket.on('data', chunk => {
  pending = Buffer.concat([pending, chunk])
  while (pending.length >= 5) {
    const type = pending[0]
    const length = pending.readUInt32BE(1)
    if (length > 8 * 1024 * 1024) { process.exit(1) }
    if (pending.length < 5 + length) return
    const payload = pending.subarray(5, 5 + length)
    pending = pending.subarray(5 + length)
    if (type === 2) write(payload)
    else if (type === 3) { if (payload.length > 0) write(payload); process.exit(0) }
  }
})
socket.on('error', error => {
  if (!connected) { process.stderr.write('SSH bridge: ' + error.message + '\n') }
  process.exit(1)
})
socket.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
`

/** The daemon-side terminal session registry. */
export class TerminalManager {
  private readonly sessions = new Map<string, Session>()
  private readonly listeners = new Set<() => void>()
  private readonly bridgePath: string
  private readonly tokenDir: string

  constructor(private readonly engine: SshEngine) {
    const dir = pluginDataDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.bridgePath = join(dir, 'bridge.cjs')
    this.tokenDir = join(dir, 'tokens')
    mkdirSync(this.tokenDir, { recursive: true, mode: 0o700 })
    writeFileSync(this.bridgePath, BRIDGE_SCRIPT, { encoding: 'utf8', mode: 0o600 })
  }

  /** Subscribe to session list changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** All sessions, newest last. */
  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()].map(session => ({ ...session.info }))
  }

  /** Bind the Paseo terminal tab id to a session. */
  bind(sessionId: string, terminalId: string, workspaceId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    session.info.terminalId = terminalId
    session.info.workspaceId = workspaceId
    this.notify()
    return true
  }

  /**
   * Create a session, start its loopback listener, and return the launch info.
   * The SSH connection runs asynchronously so the bridge can connect first and
   * answer keyboard-interactive prompts in-band.
   */
  async open(alias: string, cols = 80, rows = 24): Promise<TerminalLaunch> {
    if (this.engine.store.find(alias) === undefined) {
      throw new Error(`alias '${alias}' not found — add it first`)
    }
    const id = randomBytes(8).toString('hex')
    const token = randomBytes(24).toString('hex')
    const tokenPath = join(this.tokenDir, `${id}.token`)
    writeFileSync(tokenPath, token, { encoding: 'utf8', mode: 0o600 })
    const server = createServer(socket => { this.accept(id, socket) })
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
    } catch (error) {
      try { server.close() } catch { /* already closed */ }
      try { unlinkSync(tokenPath) } catch { /* already gone */ }
      throw error
    }
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const session: Session = {
      info: {
        id,
        alias,
        status: 'connecting',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        cols,
        rows,
      },
      server,
      port,
      token,
      tokenPath,
      output: [],
      outputBytes: 0,
      input: [],
      inputBytes: 0,
      closed: false,
    }
    this.sessions.set(id, session)
    this.notify()
    void this.connect(session)
    return {
      sessionId: id,
      command: process.execPath,
      args: [this.bridgePath, String(port), tokenPath, String(cols), String(rows)],
      cwd: paseoHome(),
      name: `SSH ${alias}`,
      cols,
      rows,
    }
  }

  /** Close one session and its shell. */
  close(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (session === undefined) return false
    this.end(session, null, undefined, true)
    return true
  }

  /** Close every session (plugin stop). */
  dispose(): void {
    for (const session of [...this.sessions.values()]) this.end(session, null, undefined, true)
    this.sessions.clear()
    this.listeners.clear()
  }

  private async connect(session: Session): Promise<void> {
    try {
      const shell = await this.engine.openShell(
        session.info.alias,
        { cols: session.info.cols, rows: session.info.rows },
        this.keyboardInteractive(session),
      )
      if (session.closed) {
        shell.close()
        return
      }
      session.shell = shell
      session.info.status = 'open'
      session.info.lastActivityAt = Date.now()
      shell.onData = (data) => {
        session.info.lastActivityAt = Date.now()
        this.sendOutput(session, data)
      }
      shell.onExit = (code, error) => {
        this.end(session, code, error)
      }
      // Input typed while the connection was authenticating.
      for (const chunk of session.input.splice(0)) shell.send(chunk)
      session.inputBytes = 0
      this.notify()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      session.info.status = 'error'
      session.info.error = message
      this.sendOutput(session, `\r\n[ssh: ${message}]\r\n`)
      this.end(session, null, message)
    }
  }

  private accept(sessionId: string, socket: Socket): void {
    const session = this.sessions.get(sessionId)
    if (session === undefined || session.closed) {
      socket.destroy()
      return
    }
    if (session.socket !== undefined) {
      // One view per session; a second bridge is a stale duplicate.
      socket.destroy()
      return
    }
    session.socket = socket
    socket.setNoDelay(true)
    let pending = Buffer.alloc(0)
    let greeted = false
    socket.on('error', () => { /* handled by close */ })
    socket.on('close', () => {
      if (session.socket === socket) session.socket = undefined
      if (!session.closed) this.end(session, null, undefined)
    })
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 5) {
        const type = pending[0]
        const length = pending.readUInt32BE(1)
        if (length > MAX_FRAME_BYTES) { socket.destroy(); return }
        if (pending.length < 5 + length) return
        const payload = pending.subarray(5, 5 + length)
        pending = pending.subarray(5 + length)
        if (!greeted) {
          if (type !== FRAME_HELLO) { socket.destroy(); return }
          greeted = true
          let hello: { token?: unknown; cols?: unknown; rows?: unknown }
          try {
            hello = JSON.parse(payload.toString('utf8')) as typeof hello
          } catch {
            socket.destroy()
            return
          }
          if (hello.token !== session.token) { socket.destroy(); return }
          if (typeof hello.cols === 'number') session.info.cols = Math.max(2, Math.trunc(hello.cols))
          if (typeof hello.rows === 'number') session.info.rows = Math.max(1, Math.trunc(hello.rows))
          session.shell?.resize(session.info.cols, session.info.rows)
          this.flushOutput(session)
          if (session.info.status === 'exited' || session.info.status === 'error') {
            this.sendExit(session)
          }
          continue
        }
        if (type === FRAME_INPUT) {
          const text = payload.toString('utf8')
          session.info.lastActivityAt = Date.now()
          if (session.pendingAuth !== undefined) this.answerAuth(session, text)
          else if (session.shell !== undefined) session.shell.send(text)
          else {
            if (session.inputBytes + payload.byteLength <= MAX_INPUT_BYTES) {
              session.input.push(text)
              session.inputBytes += payload.byteLength
            }
          }
        } else if (type === FRAME_RESIZE) {
          try {
            const size = JSON.parse(payload.toString('utf8')) as { cols?: unknown; rows?: unknown }
            if (typeof size.cols === 'number') session.info.cols = Math.max(2, Math.trunc(size.cols))
            if (typeof size.rows === 'number') session.info.rows = Math.max(1, Math.trunc(size.rows))
            session.shell?.resize(session.info.cols, session.info.rows)
          } catch { /* ignore malformed resize */ }
        }
      }
    })
  }

  private keyboardInteractive(session: Session): KeyboardInteractiveHandler {
    return (name, instructions, _lang, prompts, finish) => {
      session.pendingAuth = {
        name,
        instructions,
        prompts,
        responses: [],
        index: 0,
        buffer: '',
        finish,
      }
      let text = '\r\n'
      if (name !== '') text += name + '\r\n'
      if (instructions !== '') text += instructions + '\r\n'
      text += this.promptText(session.pendingAuth)
      this.sendOutput(session, text)
    }
  }

  private promptText(auth: PendingAuth): string {
    const prompt = auth.prompts[auth.index]
    if (prompt === undefined) return ''
    return `${prompt.prompt.trim() || 'Response'}: `
  }

  private answerAuth(session: Session, text: string): void {
    const auth = session.pendingAuth
    if (auth === undefined) return
    const prompt = auth.prompts[auth.index]
    const echo = prompt?.echo === true
    for (const char of text) {
      if (char === '\r' || char === '\n') {
        if (auth.buffer === '' && char === '\n' && auth.responses.length <= auth.index) continue
        auth.responses.push(auth.buffer)
        auth.buffer = ''
        if (echo) this.sendOutput(session, '\r\n')
        auth.index += 1
        if (auth.index >= auth.prompts.length) {
          session.pendingAuth = undefined
          try { auth.finish(auth.responses) } catch { /* connect already failed */ }
          return
        }
        this.sendOutput(session, this.promptText(auth))
        continue
      }
      if (char === '\u007f' || char === '\b') {
        if (auth.buffer !== '') {
          auth.buffer = auth.buffer.slice(0, -1)
          if (echo) this.sendOutput(session, '\b \b')
        }
        continue
      }
      if (char === '\u0003') {
        // Ctrl-C cancels the challenge: an empty answer lets ssh2 fail cleanly.
        session.pendingAuth = undefined
        try { auth.finish([]) } catch { /* connect already failed */ }
        return
      }
      if (char >= ' ' || char === '\t') {
        auth.buffer += char
        if (echo) this.sendOutput(session, char)
      }
    }
  }

  private sendOutput(session: Session, data: string | Buffer): void {
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    if (session.socket !== undefined && !session.socket.destroyed) {
      try { session.socket.write(frame(FRAME_OUTPUT, payload)) } catch { /* socket gone */ }
      return
    }
    if (session.info.status === 'exited' || session.info.status === 'error') return
    session.output.push(payload)
    session.outputBytes += payload.byteLength
    while (session.outputBytes > MAX_BUFFER_BYTES && session.output.length > 1) {
      const removed = session.output.shift()
      if (removed !== undefined) session.outputBytes -= removed.byteLength
    }
  }

  private flushOutput(session: Session): void {
    if (session.socket === undefined) return
    for (const chunk of session.output) {
      try { session.socket.write(frame(FRAME_OUTPUT, chunk)) } catch { /* socket gone */ }
    }
    session.output = []
    session.outputBytes = 0
  }

  private sendExit(session: Session): void {
    if (session.socket === undefined) return
    try {
      session.socket.write(frame(FRAME_EXIT, Buffer.alloc(0)))
      session.socket.end()
    } catch { /* socket gone */ }
  }

  private end(session: Session, code: number | null, error?: string, remove = false): void {
    if (session.closed) return
    session.closed = true
    if (session.purgeTimer !== undefined) clearTimeout(session.purgeTimer)
    if (session.pendingAuth !== undefined) {
      const finish = session.pendingAuth.finish
      session.pendingAuth = undefined
      try { finish([]) } catch { /* connect already failed */ }
    }
    if (code !== null && error === undefined) {
      const note = Buffer.from(`\r\n[ssh: session ended, exit code ${code}]\r\n`, 'utf8')
      if (session.socket !== undefined && !session.socket.destroyed) {
        try { session.socket.write(frame(FRAME_OUTPUT, note)) } catch { /* socket gone */ }
      } else {
        session.output.push(note)
        session.outputBytes += note.byteLength
      }
    }
    session.info.status = error !== undefined ? 'error' : 'exited'
    session.info.error = error
    this.sendExit(session)
    try { session.shell?.close() } catch { /* already closed */ }
    try { session.server.close() } catch { /* already closed */ }
    try { session.socket?.end() } catch { /* already closed */ }
    try { unlinkSync(session.tokenPath) } catch { /* already gone */ }
    session.socket = undefined
    if (remove) {
      this.sessions.delete(session.info.id)
    } else {
      session.purgeTimer = setTimeout(() => {
        this.sessions.delete(session.info.id)
        this.notify()
      }, EXIT_GRACE_MS)
      ;(session.purgeTimer as unknown as { unref?: () => void }).unref?.()
    }
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* listener failure must not break the registry */ }
    }
  }
}
