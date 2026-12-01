/**
 * Embedded ssh2 test server: password + publickey auth, a command shim
 * (echo / exit codes / hang), a shell that echoes input, TCP forwarding for
 * tunnel tests, a real file-backed SFTP server (ssh2-sftp-server) rooted at the
 * process cwd, and the ssh-agent forwarding request counter. No external sshd
 * required.
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server as NetServer } from 'node:net'
import { Server, utils as ssh2Utils, type ClientChannel, type Connection as ServerConnection } from 'ssh2'
import SftpServer from 'ssh2-sftp-server/index.js'

/** Test credentials. */
export const TEST_USER = 'tester'
export const TEST_PASSWORD = 'secret'

/** Observation hook for tests that must act while a command is in flight. */
let startedHook: CommandStartedHook | undefined

/**
 * Observe every accepted exec command. Passing `undefined` clears it.
 * @param hook - called with the command text once its channel is open.
 */
export function onCommandStarted(hook: CommandStartedHook | undefined): void {
  startedHook = hook
}

/** Paths to the generated client keypair (key auth tests). */
export interface KeyPairPaths {
  privateKey: string
  publicKey: string
}

/** Generate an ed25519 keypair via ssh-keygen (host and client). */
function generateKey(target: string): void {
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-f', target, '-N', '', '-q'], { stdio: 'ignore' })
}

/**
 * Notified once the shim has accepted a command and the remote channel exists.
 * Tests that need to act "while a command is running" await this instead of
 * sleeping, so the ordering is deterministic under load.
 */
export type CommandStartedHook = (command: string) => void

/** The exec shim: deterministic responses for known commands. */
function handleCommand(command: string, stream: ClientChannel): void {
  startedHook?.(command)
  const respond = (out: string, code: number): void => {
    if (out !== '') stream.write(out)
    stream.exit(code)
    stream.close()
  }
  if (command === 'echo hello') respond('hello\n', 0)
  else if (command === 'echo ok') respond('ok\n', 0)
  else if (command === 'out-and-err') {
    stream.write('hello out\n')
    // Server-side stderr is writable at runtime; the client-facing types
    // declare it readable, so narrow it for the shim.
    const stderrWriter = stream.stderr as unknown as { write(text: string): void }
    stderrWriter.write('hello err\n')
    stream.exit(0)
    stream.close()
  } else if (command === 'exit 7') respond('', 7)
  else if (command === 'true') respond('', 0)
  else if (command === 'hang') {
    // Never respond: the caller's timeout must kill the channel.
    stream.on('close', () => undefined)
  } else {
    respond('sh: unknown command\n', 127)
  }
}

/** The embedded SSH server harness. */
export class TestSshServer {
  /** Listening port. */
  readonly port: number
  /** Successful connections seen. */
  connectCount = 0
  /**
   * `auth-agent-req@openssh.com` requests received on session channels: each
   * forwarded session sends exactly one, so a test can tell whether the client
   * asked for agent forwarding and how many times.
   */
  agentRequests = 0
  /**
   * Whether the server answers the forwarding request. A false value models a
   * server with `AllowAgentForwarding no`, which rejects the request; the
   * client must then report the failure instead of silently continuing.
   */
  acceptAgentForwarding = true
  /** PTY window-change requests seen by the server. */
  readonly windowChanges: Array<{ cols: number; rows: number }> = []
  /** When set, keyboard-interactive auth asks for this code. */
  keyboardInteractiveCode: string | undefined
  /** Client keypair for key-auth tests. */
  readonly keyPair: KeyPairPaths
  private readonly server: Server
  private readonly clients: ServerConnection[]
  private readonly echoServer: NetServer
  private readonly dir: string
  /**
   * The instance being constructed, so the connection listener above can count
   * requests on it. The harness outlives every connection, so the holder is
   * always populated by the time a client connects.
   */
  private readonly harnessState: { current: TestSshServer | undefined }

  private constructor(
    port: number,
    server: Server,
    echoServer: NetServer,
    dir: string,
    keyPair: KeyPairPaths,
    clients: ServerConnection[],
    harnessState: { current: TestSshServer | undefined },
  ) {
    this.port = port
    this.server = server
    this.echoServer = echoServer
    this.dir = dir
    this.keyPair = keyPair
    this.clients = clients
    this.harnessState = harnessState
    harnessState.current = this
  }

  /** Port of the TCP echo server (tunnel target). */
  get echoPort(): number {
    const address = this.echoServer.address()
    return typeof address === 'object' && address !== null ? address.port : 0
  }

  /** Start the harness (host key + keypair generated in a temp dir). */
  static async start(): Promise<TestSshServer> {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-ssh-test-'))
    const hostKey = join(dir, 'host.key')
    generateKey(hostKey)
    const keyPair: KeyPairPaths = {
      privateKey: join(dir, 'client.key'),
      publicKey: join(dir, 'client.key.pub'),
    }
    generateKey(keyPair.privateKey)

    const echoServer = createServer((socket) => {
      socket.on('data', (chunk: Buffer) => socket.write(chunk))
    })
    await new Promise<void>((resolve) => { echoServer.listen(0, '127.0.0.1', resolve) })

    const clients: ServerConnection[] = []
    const harnessState: { current: TestSshServer | undefined } = { current: undefined }
    let connectCount = 0
    const server = new Server({ hostKeys: [readFileSync(hostKey)] }, (client) => {
      clients.push(client)
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && ctx.username === TEST_USER && ctx.password === TEST_PASSWORD) {
          ctx.accept()
          return
        }
        if (ctx.method === 'keyboard-interactive' && ctx.username === TEST_USER && harnessState.current?.keyboardInteractiveCode !== undefined) {
          const expected = harnessState.current.keyboardInteractiveCode
          ctx.prompt([{ prompt: 'Verification code: ', echo: false }], answers => {
            if (answers[0] === expected) ctx.accept()
            else ctx.reject()
          })
          return
        }
        if (ctx.method === 'publickey' && ctx.username === TEST_USER) {
          // Accept only the generated keypair: compare the offered public key
          // blob so key-auth tests prove the engine used the right key file.
          const parsed = ssh2Utils.parseKey(readFileSync(keyPair.publicKey))
          const expected = parsed instanceof Error || parsed === null ? undefined : parsed.getPublicSSH()
          if (ctx.key !== undefined && expected !== undefined && ctx.key.data.equals(expected)) {
            ctx.accept()
            return
          }
          ctx.reject()
          return
        }
        ctx.reject()
      }).on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          // ssh-agent forwarding: the client asks once per session channel
          // (before exec/shell); accepting is what makes the remote able to
          // open an `auth-agent@openssh.com` channel back through this link.
          session.on('auth-agent', (acceptAgent, rejectAgent) => {
            const harness = harnessState.current
            if (harness === undefined) {
              rejectAgent()
              return
            }
            harness.agentRequests += 1
            if (harness.acceptAgentForwarding) acceptAgent()
            else rejectAgent()
          })
          session.on('exec', (acceptExec, _rejectExec, info) => {
            const stream = acceptExec() as unknown as ClientChannel
            handleCommand(info.command, stream)
          })
          session.on('pty', (acceptPty) => acceptPty())
          session.on('window-change', (acceptWindow: () => void, _rejectWindow: unknown, info: { cols: number; rows: number }) => {
            harnessState.current?.windowChanges.push({ cols: info.cols, rows: info.rows })
            if (typeof acceptWindow === 'function') acceptWindow()
          })
          session.on('shell', (acceptShell) => {
            const stream = acceptShell() as unknown as ClientChannel
            let channelClosed = false
            stream.on('data', (chunk: Buffer) => stream.write(chunk))
            stream.on('close', () => {
              // The SSH protocol needs both sides to close the channel; echo
              // the close back (guarded against re-entry).
              if (channelClosed) return
              channelClosed = true
              try { stream.close() } catch { /* already closed */ }
            })
          })
          session.on('sftp', (acceptSftp) => {
            const sftp = acceptSftp() as unknown as { constructor: Record<string, unknown> }
            // ssh2 1.17 no longer exposes these statics on the SFTP stream;
            // ssh2-sftp-server (a test-only dependency) still reads them.
            const ctor = sftp.constructor
            ctor.STATUS_CODE = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, BAD_MESSAGE: 5, NO_CONNECTION: 6, CONNECTION_LOST: 7, OP_UNSUPPORTED: 8 }
            ctor.OPEN_MODE = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 }
            ctor.flagsToString = (flags: number): string => {
              if (flags & 2) return flags & 4 ? 'a+' : 'w'
              if (flags & 4) return 'a'
              return 'r'
            }
            new SftpServer(sftp)
          })
          session.on('subsystem', () => undefined)
        })
        client.on('tcpip', (acceptTcp, _rejectTcp, info) => {
          const stream = acceptTcp()
          const target = connect({ host: info.destIP, port: info.destPort })
          stream.pipe(target).pipe(stream)
          target.on('error', () => { try { stream.close() } catch { /* closed */ } })
        })
      })
    })
    server.on('connection', () => { connectCount += 1 })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const harness = new TestSshServer(port, server, echoServer, dir, keyPair, clients, harnessState)
    harness.connectCount = connectCount
    // The static this-binding above is awkward; keep the counter fresh via getter.
    server.on('connection', () => { harness.connectCount += 1 })
    return harness
  }

  /** Force-close every client connection (broken-connection tests). */
  killAllClients(): void {
    for (const client of this.clients) {
      try { client.end() } catch { /* already gone */ }
    }
  }

  /** Stop the harness. */
  async stop(): Promise<void> {
    try { this.echoServer.close() } catch { /* closed */ }
    await new Promise<void>((resolve) => { this.server.close(() => resolve()) })
    rmSync(this.dir, { recursive: true, force: true })
  }
}
