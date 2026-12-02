import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout } from 'node:timers';
import { Client } from 'ssh2';
export function sanitizeJumpSpec(input) {
    if (typeof input !== 'object' || input === null)
        return undefined;
    const raw = input;
    const host = typeof raw.host === 'string' ? raw.host.trim() : '';
    if (host === '')
        return undefined;
    const port = Number(raw.port);
    const jump: any = { host, port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 22 };
    if (typeof raw.username === 'string' && raw.username.trim() !== '')
        jump.username = raw.username.trim();
    if (raw.auth === 'agent' || raw.auth === 'key' || raw.auth === 'password')
        jump.auth = raw.auth;
    if (typeof raw.keyPath === 'string' && raw.keyPath !== '')
        jump.keyPath = raw.keyPath;
    if (typeof raw.passphrase === 'string' && raw.passphrase !== '')
        jump.passphrase = raw.passphrase;
    if (typeof raw.password === 'string' && raw.password !== '')
        jump.password = raw.password;
    return jump;
}
export function jumpTargetLabel(spec) {
    const jump = spec.jump;
    if (jump === undefined || jump.host.trim() === '')
        return '';
    const port = jump.port ?? 22;
    return `${jump.username ?? spec.username}@${jump.host.trim()}${port === 22 ? '' : ':' + String(port)}`;
}
export function targetWithJump(spec) {
    const label = jumpTargetLabel(spec);
    if (label !== '')
        return `${sshTarget(spec)} (via jump host ${label})`;
    if (sanitizeProxyCommand(spec.proxyCommand) !== undefined)
        return `${sshTarget(spec)} (via proxy command)`;
    return sshTarget(spec);
}
function jumpSpecOf(spec) {
    const jump = spec.jump;
    const username = typeof jump.username === 'string' && jump.username.trim() !== '' ? jump.username.trim() : spec.username;
    return {
        host: jump.host.trim(),
        port: jump.port ?? 22,
        username,
        auth: jump.auth ?? spec.auth ?? 'agent',
        keyPath: jump.keyPath ?? spec.keyPath,
        passphrase: jump.passphrase ?? spec.passphrase,
        password: jump.password ?? spec.password,
    };
}
let credentialsProvider = null;
export function setCredentialResolver(resolver) {
    credentialsProvider = resolver;
}
export async function resolveSecretVia(provider, value) {
    if (value === undefined)
        return undefined;
    if (!value.startsWith('env:'))
        return value;
    const name = value.slice(4);
    let providerError = null;
    if (provider !== null && provider !== undefined && typeof provider.resolve === 'function') {
        try {
            const resolved = await provider.resolve(name);
            if (resolved !== null && resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '') {
                return resolved.value;
            }
        }
        catch (error) {
            providerError = error instanceof Error ? error.message : String(error);
        }
    }
    const fromEnv = process.env[name];
    if (fromEnv !== undefined && fromEnv !== '')
        return fromEnv;
    const detail = providerError === null ? '' : `(credential service error: ${providerError})`;
    const missing = provider === null ? 'The credential service is unavailable; ' : '';
    throw new Error(`credential not set: ${name}${detail} — ${missing}the environment variable is not set either`);
}
export async function resolveSecret(value) {
    return resolveSecretVia(credentialsProvider, value);
}
export function expandHome(path) {
    if (path === '~')
        return homedir();
    if (path.startsWith('~/'))
        return join(homedir(), path.slice(2));
    if (path.startsWith('~')) {
        throw new Error(`keyPath supports ~ and ~/ expansion only (not ${path.split(/[\\/]/)[0]}); use an absolute path or a ~/ relative path`);
    }
    return path;
}
export function sshTarget(spec) {
    const port = spec.port ?? 22;
    return `${spec.username}@${spec.host}${port === 22 ? '' : ':' + String(port)}`;
}
export function shJoin(argv) {
    return argv.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
}
export function poolKey(spec) {
    const basis = `${spec.username}@${spec.host.trim().toLowerCase()}:${String(spec.port ?? 22)}`;
    const label = jumpTargetLabel(spec);
    if (label !== '')
        return `${basis}|jump:${label.toLowerCase()}`;
    const proxyCommand = sanitizeProxyCommand(spec.proxyCommand);
    if (proxyCommand !== undefined) {
        return `${basis}|cmd:${createHash('sha256').update(proxyCommand).digest('hex').slice(0, 12)}`;
    }
    return basis;
}
const JUMP_CHANNEL_TIMEOUT_MS = 15_000;
export async function dialJump(options) {
    const jumpSpec = jumpSpecOf(options.spec);
    const label = jumpTargetLabel(options.spec);
    const destination = sshTarget(options.spec);
    const bastion = new Client();
    const closeQuietly = () => {
        try {
            bastion.end();
        }
        catch {
        }
    };
    let connectConfig;
    try {
        connectConfig = await buildConnectConfig(jumpSpec);
    }
    catch (error) {
        throw new Error(`jump host connection failed (${label}): ${error instanceof Error ? error.message : String(error)}`);
    }
    const policy = applyHostKeyPolicy({ connectConfig, spec: jumpSpec, store: options.store, logger: options.logger, target: `jump host ${label}` });
    await new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            closeQuietly();
            reject(error);
        };
        bastion.once('ready', () => {
            if (settled)
                return;
            settled = true;
            resolve(undefined);
        });
        bastion.on('error', (error) => {
            fail(new Error(policy.mismatchMessage() ?? `jump host connection failed (${label}): ${error.message}`));
        });
        bastion.once('close', () => {
            fail(new Error(`jump host connection closed (${label}): the target connection was not established`));
        });
        if (connectConfig.tryKeyboard === true) {
            const password = connectConfig.password ?? '';
            bastion.on('keyboard-interactive', (_name, _instructions, _lang, _prompts, finishKb) => {
                finishKb([password]);
            });
        }
        try {
            bastion.connect(connectConfig);
        }
        catch (error) {
            fail(new Error(`jump host connection failed (${label}): ${error instanceof Error ? error.message : String(error)}`));
        }
    });
    const sock = await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            closeQuietly();
            reject(new Error(`jump host channel open timed out (${label} → ${destination}, no response in ${String(JUMP_CHANNEL_TIMEOUT_MS / 1000)}s): the jump host may not allow forwarding or may not respond`));
        }, JUMP_CHANNEL_TIMEOUT_MS) as unknown as NodeJS.Timeout;
        timer.unref?.();
        bastion.forwardOut('127.0.0.1', 0, options.spec.host, options.spec.port ?? 22, (error, channel) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (error !== undefined && error !== null) {
                closeQuietly();
                reject(new Error(`jump host channel open failed (${label} → ${destination}): ${error.message}`));
                return;
            }
            resolve(channel);
        });
    });
    options.logger?.info(`[paseo-docker] ssh ${destination}: forwarding channel established through jump host ${label} (ProxyJump)`);
    return { bastion, sock };
}
export const PROXY_COMMAND_MAX = 2000;
const PROXY_STDERR_KEEP = 2048;
const PROXY_STDERR_SHOWN = 300;
const PROXY_KILL_GRACE_MS = 2000;
const PROXY_VALUE_SAFE = /^[A-Za-z0-9._@:\[\]-]+$/;
export const PROXY_COMMAND_DISABLED = 'ProxyCommand is disabled: local command execution is off by default. Open Settings → Plugins → Docker → SSH and turn on "Allow ProxyCommand", then retry.'
    + 'A target with a proxy command does not fall back to a direct connection while it is disabled — a direct connection would usually fail too and would disguise a configuration problem as a network problem.';
export function sanitizeProxyCommand(input) {
    if (typeof input !== 'string')
        return undefined;
    const trimmed = input.trim();
    if (trimmed === '' || trimmed.length > PROXY_COMMAND_MAX)
        return undefined;
    if (/[\r\n\0]/.test(trimmed))
        return undefined;
    return trimmed;
}
export function expandProxyCommand(command, spec) {
    const values = {
        h: spec.host,
        n: spec.host,
        p: String(spec.port ?? 22),
        r: spec.username,
    };
    return command.replace(/%(.)/g, (whole, key) => {
        if (key === '%')
            return '%';
        const value = values[key];
        if (value === undefined)
            return whole;
        if (!PROXY_VALUE_SAFE.test(value)) {
            throw new Error(`%${key} in the proxy command cannot be expanded: the target hostname or username contains shell-special characters (only letters, digits, and . _ @ : [ ] - are allowed)`);
        }
        return value;
    });
}
function killProxyChild(child) {
    const pid = child.pid;
    const kill = (signal) => {
        try {
            if (pid !== undefined && process.platform !== 'win32')
                process.kill(-pid, signal);
            else
                child.kill(signal);
        }
        catch {
            try {
                child.kill(signal);
            }
            catch {
            }
        }
    };
    kill('SIGTERM');
    const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null)
            kill('SIGKILL');
    }, PROXY_KILL_GRACE_MS) as unknown as NodeJS.Timeout;
    timer.unref?.();
}
export async function dialProxyCommand(options) {
    const raw = sanitizeProxyCommand(options.spec.proxyCommand);
    if (raw === undefined)
        throw new Error('the proxy command is empty (proxyCommand needs a non-empty single-line command)');
    if ((options.allowed?.() ?? false) !== true)
        throw new Error(PROXY_COMMAND_DISABLED);
    const destination = sshTarget(options.spec);
    const command = expandProxyCommand(raw, options.spec);
    const child = spawn(command, {
        shell: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
    });
    const stdout = child.stdout;
    const stdin = child.stdin;
    const stderr = child.stderr;
    if (stdout === null || stdin === null || stderr === null) {
        killProxyChild(child);
        throw new Error('the proxy command failed to start: stdio pipes were not created');
    }
    const sock = Duplex.from({ readable: stdout, writable: stdin });
    let failure = null;
    let disposed = false;
    let transportClosed = false;
    const chunks = [];
    let kept = 0;
    const stderrExcerpt = () => {
        if (chunks.length === 0)
            return '';
        const text = Buffer.concat(chunks).toString('utf8').replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim();
        return text.slice(0, PROXY_STDERR_SHOWN);
    };
    const stderrTail = () => {
        const text = stderrExcerpt();
        return text === '' ? '' : `; stderr: ${text}`;
    };
    stderr.on('data', (chunk) => {
        if (kept >= PROXY_STDERR_KEEP)
            return;
        kept += chunk.length;
        chunks.push(chunk);
    });
    const recordFailure = (error) => {
        failure = error;
        try {
            sock.destroy();
        }
        catch {
        }
    };
    child.on('error', (error) => {
        recordFailure(new Error(`proxy command error: ${error.message}`));
    });
    child.on('exit', (code, signal) => {
        if (disposed)
            return;
        const how = signal !== null ? `terminated by signal ${signal}` : `exit code ${String(code)}`;
        recordFailure(new Error(`proxy command exited (${how})${stderrTail()}`));
    });
    await new Promise((resolve, reject) => {
        let settled = false;
        child.once('spawn', () => {
            if (settled)
                return;
            settled = true;
            resolve(undefined);
        });
        child.once('error', (error) => {
            if (settled)
                return;
            settled = true;
            reject(new Error(`proxy command failed to start: ${error.message}`));
        });
    });
    options.logger?.info(`[paseo-docker] ssh ${destination}: started the proxy command as transport (ProxyCommand)`);
    const dispose = () => {
        if (disposed)
            return;
        disposed = true;
        try {
            sock.destroy();
        }
        catch {
        }
        killProxyChild(child);
    };
    sock.once('end', () => {
        transportClosed = true;
    });
    sock.once('close', () => {
        transportClosed = true;
        if (!disposed)
            killProxyChild(child);
    });
    sock.on('error', (error) => {
        if (disposed)
            return;
        if (error.name === 'AbortError' || (error as any).code === 'ABORT_ERR')
            return;
        recordFailure(new Error(`proxy command transport error: ${error.message}`));
    });
    return {
        child,
        sock,
        failure: () => {
            if (failure !== null)
                return failure;
            if (disposed || !transportClosed)
                return null;
            const tail = stderrTail();
            return new Error(`proxy command transport closed${tail === '' ? ' (the command finished)' : tail}`);
        },
        stderrHint: () => {
            if (disposed)
                return '';
            const text = stderrExcerpt();
            return text === '' ? '' : `; proxy command stderr: ${text}`;
        },
        dispose,
    };
}
export function proxyFailureSuffix(proxy) {
    if (proxy === null)
        return '';
    const failure = proxy.failure();
    if (failure !== null)
        return `; ${failure.message}`;
    return proxy.stderrHint();
}
class ByteSink {
    maxBytes;
    keepTail;
    lineAlign;
    chunks = [];
    bytes = 0;
    truncated = false;
    constructor(maxBytes, keepTail, lineAlign = false) {
        this.maxBytes = maxBytes;
        this.keepTail = keepTail;
        this.lineAlign = lineAlign;
    }
    push(chunk) {
        this.chunks.push(chunk);
        this.bytes += chunk.length;
        if (this.bytes <= this.maxBytes)
            return;
        this.truncated = true;
        if (this.keepTail) {
            let excess = this.bytes - this.maxBytes;
            while (excess > 0 && this.chunks.length > 0) {
                const head = this.chunks[0];
                if (head.length <= excess) {
                    excess -= head.length;
                    this.chunks.shift();
                }
                else {
                    this.chunks[0] = head.subarray(excess);
                    excess = 0;
                }
            }
        }
        else {
            let room = this.maxBytes;
            const kept = [];
            for (const item of this.chunks) {
                if (room <= 0)
                    break;
                kept.push(room >= item.length ? item : item.subarray(0, room));
                room -= item.length;
            }
            this.chunks = kept;
        }
        this.bytes = this.maxBytes;
    }
    decode(decoder) {
        let text = '';
        for (const chunk of this.chunks)
            text += decoder.write(chunk);
        text += decoder.end();
        if (this.lineAlign && this.keepTail && this.truncated) {
            const nl = text.indexOf('\n');
            return nl === -1 ? '' : text.slice(nl + 1);
        }
        return text;
    }
}
const IDLE_MS = 120_000;
const SWEEP_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const KILL_GRACE_MS = 500;
function connectTimeoutMs() {
    const raw = Number(process.env.PASEO_DOCKER_CONNECT_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 20_000;
}
function shortChannelLimit() {
    const raw = Number(process.env.PASEO_DOCKER_SHORT_CHANNELS);
    return Number.isInteger(raw) && raw > 0 ? raw : 2;
}
const MAX_STREAMS_PER_TARGET = 8;
export function streamBudgetError(target, busy, max = MAX_STREAMS_PER_TARGET) {
    if (busy < max)
        return null;
    return `${target} reached its live-stream limit (${String(busy)}/${String(max)}): `
        + `close some log follows or select fewer containers for merged logs, then retry`;
}
export const SSH_TIMEOUT_HINT = 'If this host is reachable only through a jump host, configure the jump host on the SSH connection-book entry this target references'
    + ' (importing ~/.ssh/config into the connection book adds ProxyJump automatically);'
    + 'after filling in ProxyCommand there, also turn on "Allow ProxyCommand" in Settings → Plugins → Docker → SSH';
export function describeExecError(message) {
    if (/Timed out|ETIMEDOUT/i.test(message))
        return `${message}: ${SSH_TIMEOUT_HINT}`;
    if (!isChannelExhaustedError(message))
        return message;
    return `${message} (the remote sshd channel budget is full: close some log follows or select fewer containers for merged logs;`
        + `the plugin rebuilt the connection and retried once)`;
}
export function isChannelExhaustedError(message) {
    return /Channel open failure|no more sessions|open failed/i.test(message);
}
export function isTransportError(message) {
    if (/channel open timed out|SSH connection timed out/i.test(message))
        return true;
    return /Not connected|connection lost|ECONNRESET|EPIPE|ETIMEDOUT|keepalive|No response from server/i.test(message);
}
export function shouldRecycleConn(conn, now, idleMs = IDLE_MS) {
    if (conn.busy > 0 || (conn.inflight ?? 0) > 0)
        return false;
    return now - conn.lastUsed >= idleMs;
}
export class ShortChannelGate {
    limit;
    active = 0;
    waiters = [];
    constructor(limit = shortChannelLimit()) {
        this.limit = limit;
    }
    async acquire() {
        if (this.active < this.limit) {
            this.active += 1;
            return this.releaseFn();
        }
        await new Promise((resolve) => this.waiters.push(resolve));
        return this.releaseFn();
    }
    get inUse() {
        return this.active;
    }
    get queued() {
        return this.waiters.length;
    }
    dispose() {
        const pending = this.waiters.splice(0);
        for (const resolve of pending)
            resolve(undefined);
    }
    releaseFn() {
        let released = false;
        return () => {
            if (released)
                return;
            released = true;
            const next = this.waiters.shift();
            if (next !== undefined) {
                next();
                return;
            }
            this.active = Math.max(0, this.active - 1);
        };
    }
}
export class RemoteExec {
    logger;
    store;
    options;
    conns = new Map();
    gates = new Map();
    sweeper = null;
    constructor(logger, store, options = {}) {
        this.logger = logger;
        this.store = store;
        this.options = options;
    }
    disposeAll() {
        if (this.sweeper !== null) {
            clearInterval(this.sweeper);
            this.sweeper = null;
        }
        for (const rt of this.conns.values()) {
            rt.disposed = true;
            try {
                rt.client.end();
            }
            catch {
            }
            try {
                rt.jump?.end();
            }
            catch {
            }
            rt.jump = null;
            rt.proxy?.dispose();
            rt.proxy = null;
        }
        this.conns.clear();
        for (const gate of this.gates.values())
            gate.dispose();
        this.gates.clear();
    }
    gateFor(key) {
        const existing = this.gates.get(key);
        if (existing !== undefined)
            return existing;
        const gate = new ShortChannelGate();
        this.gates.set(key, gate);
        return gate;
    }
    async run(spec, argv, options) {
        const command = shJoin(argv);
        const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
        const started = Date.now();
        const key = poolKey(spec);
        const releaseSlot = await this.gateFor(key).acquire();
        try {
            if (options?.signal?.aborted === true) {
                return { code: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: Date.now() - started };
            }
            const channel = await this.openChannel(spec, command, timeoutMs, 0);
            const rt = this.conns.get(key);
            if (rt !== undefined)
                rt.inflight += 1;
            try {
                return await new Promise((resolve, reject) => {
                    const stdoutSink = new ByteSink(maxBytes, options?.keepTail === true, options?.lineAlign === true);
                    const stderrSink = new ByteSink(maxBytes, options?.keepTail === true, options?.lineAlign === true);
                    const stdoutDecoder = new StringDecoder('utf8');
                    const stderrDecoder = new StringDecoder('utf8');
                    let timedOut = false;
                    let settled = false;
                    let interrupted = false;
                    let timer = null;
                    let cleanupAbort = () => { };
                    const finish = (code) => {
                        if (settled)
                            return;
                        settled = true;
                        if (timer !== null)
                            clearTimeout(timer);
                        cleanupAbort();
                        const current = this.conns.get(key);
                        if (current !== undefined)
                            current.lastUsed = Date.now();
                        resolve({
                            code,
                            stdout: stdoutSink.decode(stdoutDecoder),
                            stderr: stderrSink.decode(stderrDecoder),
                            timedOut,
                            truncated: stdoutSink.truncated || stderrSink.truncated,
                            durationMs: Date.now() - started,
                        });
                    };
                    const interrupt = (why) => {
                        if (settled || interrupted)
                            return;
                        interrupted = true;
                        if (timer !== null)
                            clearTimeout(timer);
                        if (why === 'timeout')
                            timedOut = true;
                        try {
                            channel.signal('KILL');
                        }
                        catch {
                        }
                        channel.close();
                        finish(null);
                    };
                    timer = setTimeout(() => {
                        interrupt('timeout');
                    }, timeoutMs);
                    if (options?.signal !== undefined) {
                        const onAbort = () => {
                            interrupt('abort');
                        };
                        if (options.signal.aborted)
                            onAbort();
                        else
                            options.signal.addEventListener('abort', onAbort, { once: true });
                        cleanupAbort = () => {
                            options.signal?.removeEventListener('abort', onAbort);
                        };
                    }
                    channel.on('data', (chunk) => {
                        stdoutSink.push(chunk);
                    });
                    channel.stderr.on('data', (chunk) => {
                        stderrSink.push(chunk);
                    });
                    channel.on('close', (code) => {
                        finish(typeof code === 'number' ? code : null);
                    });
                    channel.on('error', (error) => {
                        if (settled)
                            return;
                        settled = true;
                        if (timer !== null)
                            clearTimeout(timer);
                        cleanupAbort();
                        reject(new Error(`SSH exec channel error: ${error.message}`));
                    });
                    if (options?.input !== undefined)
                        channel.end(options.input);
                });
            }
            finally {
                if (rt !== undefined)
                    rt.inflight = Math.max(0, rt.inflight - 1);
            }
        }
        finally {
            releaseSlot();
        }
    }
    async stream(spec, argv, handlers, signal) {
        const command = shJoin(argv);
        await this.acquire(spec);
        const key = poolKey(spec);
        let holder = this.conns.get(key);
        if (holder === undefined) {
            throw new Error(`SSH connection state error (${sshTarget(spec)}): retry; if it keeps happening, report it`);
        }
        {
            const denied = streamBudgetError(sshTarget(spec), holder.busy);
            if (denied !== null)
                throw new Error(denied);
            holder.busy += 1;
        }
        const moveBusyToLive = () => {
            const live = this.conns.get(key);
            if (live !== undefined && live !== holder) {
                holder.busy = Math.max(0, holder.busy - 1);
                live.busy += 1;
                holder = live;
            }
        };
        let released = false;
        const release = () => {
            if (released)
                return;
            released = true;
            holder.busy = Math.max(0, holder.busy - 1);
            holder.lastUsed = Date.now();
        };
        try {
            if (signal?.aborted === true)
                return { code: null };
            const channel = await this.openChannel(spec, command, DEFAULT_TIMEOUT_MS, 0);
            moveBusyToLive();
            const abortedWhileConnecting = () => signal?.aborted === true;
            if (!abortedWhileConnecting())
                handlers.onStart?.();
            return await new Promise((resolve, reject) => {
                const stdoutDecoder = new StringDecoder('utf8');
                const stderrDecoder = new StringDecoder('utf8');
                let settled = false;
                const onAbort = () => {
                    if (settled)
                        return;
                    try {
                        channel.signal('KILL');
                    }
                    catch {
                    }
                    channel.close();
                    finish(null);
                };
                const finish = (code) => {
                    if (settled)
                        return;
                    settled = true;
                    signal?.removeEventListener('abort', onAbort);
                    const stdoutTail = stdoutDecoder.end();
                    if (stdoutTail !== '')
                        handlers.onStdout(stdoutTail);
                    const stderrTail = stderrDecoder.end();
                    if (stderrTail !== '')
                        handlers.onStderr(stderrTail);
                    resolve({ code });
                };
                if (signal !== undefined) {
                    if (signal.aborted)
                        onAbort();
                    else
                        signal.addEventListener('abort', onAbort, { once: true });
                }
                channel.on('data', (chunk) => {
                    if (settled)
                        return;
                    const text = stdoutDecoder.write(chunk);
                    if (text !== '')
                        handlers.onStdout(text);
                });
                channel.stderr.on('data', (chunk) => {
                    if (settled)
                        return;
                    const text = stderrDecoder.write(chunk);
                    if (text !== '')
                        handlers.onStderr(text);
                });
                channel.on('close', (code) => {
                    finish(typeof code === 'number' ? code : null);
                });
                channel.on('error', (error) => {
                    if (settled)
                        return;
                    settled = true;
                    signal?.removeEventListener('abort', onAbort);
                    reject(new Error(`SSH exec channel error: ${describeExecError(error.message)}`));
                });
            });
        }
        finally {
            release();
        }
    }
    ensureSweeper() {
        if (this.sweeper !== null)
            return;
        this.sweeper = setInterval(() => {
            const now = Date.now();
            for (const [key, rt] of this.conns) {
                if (!shouldRecycleConn(rt, now))
                    continue;
                this.conns.delete(key);
                try {
                    rt.client.end();
                }
                catch {
                }
                try {
                    rt.jump?.end();
                }
                catch {
                }
                rt.jump = null;
                rt.proxy?.dispose();
                rt.proxy = null;
            }
            if (this.conns.size === 0 && this.sweeper !== null) {
                clearInterval(this.sweeper);
                this.sweeper = null;
            }
        }, SWEEP_MS);
        this.sweeper.unref?.();
    }
    async openChannel(spec, command, timeoutMs, attempt) {
        const client = await this.acquire(spec);
        try {
            return await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`SSH exec channel open timed out (${String(timeoutMs)}ms): ${sshTarget(spec)}`));
                }, timeoutMs);
                client.exec(command, (error, ch) => {
                    clearTimeout(timer);
                    if (error !== undefined && error !== null) {
                        reject(new Error(`SSH exec failed: ${describeExecError(error.message)}`));
                        return;
                    }
                    resolve(ch);
                });
            });
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const exhausted = isChannelExhaustedError(message);
            if (attempt === 0 && (isTransportError(message) || exhausted)) {
                if (exhausted) {
                    this.logger.warn(`[paseo-docker] ssh ${sshTarget(spec)}: the remote refused a new channel (channel budget full): rebuilt the connection and retried`);
                }
                const key = poolKey(spec);
                const stale = this.conns.get(key);
                if (stale !== undefined && stale.client === client) {
                    try {
                        stale.jump?.end();
                    }
                    catch {
                    }
                    stale.jump = null;
                    stale.proxy?.dispose();
                    stale.proxy = null;
                }
                this.dropConn(key, client);
                try {
                    client.end();
                }
                catch {
                }
                return await this.openChannel(spec, command, timeoutMs, 1);
            }
            throw error;
        }
    }
    async acquire(spec) {
        this.ensureSweeper();
        const key = poolKey(spec);
        const existing = this.conns.get(key);
        if (existing !== undefined) {
            existing.lastUsed = Date.now();
            return existing.ready;
        }
        const target = sshTarget(spec);
        const client = new Client();
        let resolveReady;
        let rejectReady;
        const ready = new Promise((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        const entry = { client, lastUsed: Date.now(), ready, busy: 0, inflight: 0, disposed: false, jump: null, proxy: null };
        this.conns.set(key, entry);
        ready.catch(() => {
        });
        let settled = false;
        let timer = null;
        const ownsEntry = () => this.conns.get(key) === entry && !entry.disposed;
        const forceClose = () => {
            try {
                client.end();
            }
            catch {
            }
            try {
                client.destroy();
            }
            catch {
            }
        };
        const closeTransport = () => {
            const jump = entry.jump;
            entry.jump = null;
            if (jump !== null) {
                try {
                    jump.end();
                }
                catch {
                }
            }
            const proxy = entry.proxy;
            entry.proxy = null;
            proxy?.dispose();
        };
        const settleError = (error) => {
            if (settled)
                return;
            settled = true;
            if (timer !== null)
                clearTimeout(timer);
            const finalError = ownsEntry() ? error : new Error(`SSH connection was released while being established (${target}): retry`);
            this.dropConn(key, client);
            forceClose();
            closeTransport();
            rejectReady(finalError);
        };
        try {
            const connectConfig = await buildConnectConfig(spec);
            const proxyCommand = sanitizeProxyCommand(spec.proxyCommand);
            if (spec.jump !== undefined) {
                if (proxyCommand !== undefined) {
                    this.logger.warn(`[paseo-docker] ssh ${sshTarget(spec)}: both a jump host and a proxy command are configured; following OpenSSH semantics the jump host wins (ProxyJump) and the proxy command is ignored`);
                }
                const dialed = await dialJump({ spec, store: this.store, logger: this.logger });
                entry.jump = dialed.bastion;
                connectConfig.sock = dialed.sock;
            }
            else if (proxyCommand !== undefined) {
                const dialed = await dialProxyCommand({ spec, allowed: this.options.proxyCommandAllowed, logger: this.logger });
                entry.proxy = dialed;
                connectConfig.sock = dialed.sock;
            }
            const policy = applyHostKeyPolicy({ connectConfig, spec, store: this.store, logger: this.logger, target });
            const describe = (error, fallback) => {
                const mismatch = policy.mismatchMessage();
                if (mismatch !== null)
                    return new Error(mismatch);
                const hint = /Timed out|ETIMEDOUT/i.test(error.message) ? `: ${SSH_TIMEOUT_HINT}` : '';
                return new Error(`${fallback}: ${error.message}${hint}${proxyFailureSuffix(entry.proxy)}`);
            };
            timer = setTimeout(() => {
                settleError(new Error(`SSH connection timed out (${targetWithJump(spec)}): ${SSH_TIMEOUT_HINT}`));
            }, connectTimeoutMs());
            client.once('ready', () => {
                if (settled)
                    return;
                settled = true;
                if (timer !== null)
                    clearTimeout(timer);
                if (!ownsEntry()) {
                    this.dropConn(key, client);
                    forceClose();
                    closeTransport();
                    rejectReady(new Error(`SSH connection was released (${target}): retry`));
                    return;
                }
                entry.lastUsed = Date.now();
                resolveReady(client);
            });
            client.on('error', (error) => {
                settleError(describe(error, `SSH connection failed (${targetWithJump(spec)})`));
            });
            client.on('close', () => {
                const proxySuffix = proxyFailureSuffix(entry.proxy);
                this.dropConn(key, client);
                closeTransport();
                if (!settled)
                    settleError(new Error(`SSH connection failed (${targetWithJump(spec)}): the connection closed before the handshake completed${proxySuffix}`));
            });
            try {
                client.connect(connectConfig);
            }
            catch (error) {
                settleError(error instanceof Error ? error : new Error(String(error)));
            }
        }
        catch (error) {
            settleError(error instanceof Error ? error : new Error(String(error)));
        }
        return ready;
    }
    dropConn(key, client) {
        if (client !== undefined && this.conns.get(key)?.client !== client)
            return;
        this.conns.delete(key);
    }
}
export async function buildConnectConfig(spec) {
    const auth = spec.auth ?? 'agent';
    const base: any = {
        host: spec.host,
        port: spec.port ?? 22,
        username: spec.username,
        readyTimeout: connectTimeoutMs(),
        keepaliveInterval: 10_000,
        keepaliveCountMax: 3,
        hostHash: 'sha256',
    };
    if (auth === 'agent') {
        if (process.env.SSH_AUTH_SOCK === undefined || process.env.SSH_AUTH_SOCK === '') {
            throw new Error(`auth=agent but SSH_AUTH_SOCK is not set (is ssh-agent running?): ssh-agent is the most likely cause. Use auth=key or auth=password, or start ssh-agent first`);
        }
        base.agent = process.env.SSH_AUTH_SOCK;
    }
    else if (auth === 'key') {
        if (typeof spec.keyPath !== 'string' || spec.keyPath.trim() === '') {
            throw new Error('auth=key needs keyPath (the private key path)');
        }
        base.privateKey = readFileSync(expandHome(spec.keyPath.trim()));
        const passphrase = await resolveSecret(spec.passphrase);
        if (passphrase !== undefined)
            base.passphrase = passphrase;
    }
    else {
        const password = await resolveSecret(spec.password);
        if (password === undefined)
            throw new Error('auth=password needs password (or an env:NAME credential reference)');
        base.password = password;
        base.tryKeyboard = true;
    }
    if (spec.agentForward === true && process.env.SSH_AUTH_SOCK !== undefined && process.env.SSH_AUTH_SOCK !== '') {
        base.agent = base.agent ?? process.env.SSH_AUTH_SOCK;
    }
    if (spec.agentForward === true && base.agent !== undefined)
        base.agentForward = true;
    return base;
}
export function applyHostKeyPolicy(options) {
    const { connectConfig, spec, store, logger, target } = options;
    const port = spec.port ?? 22;
    let hostKeyMismatch = null;
    connectConfig.hostVerifier = (hash) => {
        const host = spec.host.trim().toLowerCase();
        const known = store?.get(host, port);
        if (known === undefined || known.length === 0) {
            store?.record(host, port, hash);
            logger?.info(`[paseo-docker] ssh ${target}: first connection, recorded host key fingerprint sha256:${hash} (TOFU)`);
            return true;
        }
        if (known.includes(hash))
            return true;
        hostKeyMismatch =
            `SSH host key fingerprint changed: ${target} has sha256:${known.join(' / ')} recorded, but this connection presented sha256:${hash}.` +
                'The host may have been reinstalled or rekeyed, or this may be a man-in-the-middle (MITM). Once you are sure it is safe, open Settings → Plugins → Docker → SSH host keys and delete this host, then reconnect.';
        logger?.warn(`[paseo-docker] ${hostKeyMismatch}`);
        return false;
    };
    return { mismatchMessage: () => hostKeyMismatch };
}
export async function runLocal(argv, options) {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
    const started = Date.now();
    const [bin, ...args] = argv;
    if (bin === undefined)
        throw new Error('runLocal needs at least one argv element');
    if (options?.signal?.aborted === true) {
        return { code: null, stdout: '', stderr: '', timedOut: false, truncated: false, durationMs: 0 };
    }
    return await new Promise((resolve, reject) => {
        const stdoutSink = new ByteSink(maxBytes, options?.keepTail === true, options?.lineAlign === true);
        const stderrSink = new ByteSink(maxBytes, options?.keepTail === true, options?.lineAlign === true);
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let timedOut = false;
        let settled = false;
        let interrupted = false;
        let reapTimer = null;
        let cleanupAbort = () => { };
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: options?.env ?? process.env });
        const finish = (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (reapTimer !== null)
                clearTimeout(reapTimer);
            cleanupAbort();
            resolve({
                code,
                stdout: stdoutSink.decode(stdoutDecoder),
                stderr: stderrSink.decode(stderrDecoder),
                timedOut,
                truncated: stdoutSink.truncated || stderrSink.truncated,
                durationMs: Date.now() - started,
            });
        };
        const interrupt = (why) => {
            if (settled || interrupted)
                return;
            interrupted = true;
            if (timer !== null)
                clearTimeout(timer);
            if (why === 'timeout')
                timedOut = true;
            try {
                child.kill('SIGKILL');
            }
            catch {
            }
            if (reapTimer !== null)
                return;
            reapTimer = setTimeout(() => {
                try {
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                }
                catch {
                }
                child.unref?.();
                finish(null);
            }, KILL_GRACE_MS);
            reapTimer.unref?.();
        };
        const timer = setTimeout(() => {
            interrupt('timeout');
        }, timeoutMs);
        if (options?.signal !== undefined) {
            const onAbort = () => {
                interrupt('abort');
            };
            if (options.signal.aborted)
                onAbort();
            else
                options.signal.addEventListener('abort', onAbort, { once: true });
            cleanupAbort = () => {
                options.signal?.removeEventListener('abort', onAbort);
            };
        }
        child.stdout.on('data', (chunk) => {
            stdoutSink.push(chunk);
        });
        child.stderr.on('data', (chunk) => {
            stderrSink.push(chunk);
        });
        child.once('error', (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (reapTimer !== null)
                clearTimeout(reapTimer);
            cleanupAbort();
            reject(new Error(`cannot run ${bin}: ${error.message}`));
        });
        child.once('close', (code) => {
            finish(code);
        });
        if (options?.input !== undefined)
            child.stdin.end(options.input);
        else
            child.stdin.end();
    });
}
export function runLocalStream(argv, handlers, signal, env) {
    const [bin, ...args] = argv;
    if (bin === undefined)
        throw new Error('runLocalStream needs at least one argv element');
    return new Promise((resolve, reject) => {
        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let settled = false;
        let killTimer = null;
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env });
        const onAbort = () => {
            if (settled)
                return;
            try {
                child.kill('SIGTERM');
            }
            catch {
            }
            if (killTimer === null) {
                killTimer = setTimeout(() => {
                    if (settled)
                        return;
                    try {
                        child.kill('SIGKILL');
                    }
                    catch {
                    }
                }, 2000);
                killTimer.unref?.();
            }
        };
        if (signal !== undefined) {
            if (signal.aborted)
                onAbort();
            else
                signal.addEventListener('abort', onAbort, { once: true });
        }
        child.stdout.on('data', (chunk) => {
            const text = stdoutDecoder.write(chunk);
            if (text !== '')
                handlers.onStdout(text);
        });
        child.stderr.on('data', (chunk) => {
            const text = stderrDecoder.write(chunk);
            if (text !== '')
                handlers.onStderr(text);
        });
        child.once('spawn', () => {
            if (settled)
                return;
            handlers.onStart?.();
        });
        child.once('error', (error) => {
            if (settled)
                return;
            settled = true;
            if (killTimer !== null)
                clearTimeout(killTimer);
            signal?.removeEventListener('abort', onAbort);
            reject(new Error(`cannot run ${bin}: ${error.message}`));
        });
        child.once('close', (code) => {
            if (settled)
                return;
            settled = true;
            if (killTimer !== null)
                clearTimeout(killTimer);
            signal?.removeEventListener('abort', onAbort);
            const stdoutTail = stdoutDecoder.end();
            if (stdoutTail !== '')
                handlers.onStdout(stdoutTail);
            const stderrTail = stderrDecoder.end();
            if (stderrTail !== '')
                handlers.onStderr(stderrTail);
            resolve({ code });
        });
    });
}
