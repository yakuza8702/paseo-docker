/**
 * Daemon-side configuration store.
 *
 * The Paseo settings document holds switches and limits only. Targets and
 * TOFU host-key records live here, in a 0600 file, because a target can carry
 * a password or passphrase and Paseo settings documents are readable by every
 * authorized client.
 *
 * The file is deliberately compatible in spirit with the DSH plugin's
 * settings shape: same target fields, same fingerprint records, same merge
 * rules. It is not a byte-for-byte migration; a user re-adds targets in the
 * settings screen.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DockerTarget, HostKeyRecord, TargetSummary } from '../shared/types'

const FORMAT_VERSION = 1
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const SSH_TARGET_DEFAULT_PORT = 22

interface StoreFile {
  version: number
  targets: DockerTarget[]
  hostKeys: HostKeyRecord[]
}

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim()
  if (configured !== undefined && configured !== '') return resolve(configured)
  return join(homedir(), '.paseo')
}

export function storePath(): string {
  return join(paseoHome(), 'plugin-paseo-docker', 'targets.json')
}

export function paseoBooksPath(): string {
  return join(paseoHome(), 'plugin-paseo-ssh', 'hosts.json')
}

function emptyStore(): StoreFile {
  return { version: FORMAT_VERSION, targets: [], hostKeys: [] }
}

function readStore(): StoreFile {
  const path = storePath()
  if (!existsSync(path)) return emptyStore()
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoreFile>
    return {
      version: FORMAT_VERSION,
      targets: sanitizeTargets(raw.targets),
      hostKeys: sanitizeHostKeys(raw.hostKeys),
    }
  } catch (error) {
    // Never overwrite an unreadable store with an empty one. Move it aside so
    // the next save starts clean while the original stays available.
    const aside = `${path}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
    try {
      renameSync(path, aside)
      console.warn(`[paseo-docker] target store was unreadable (${error instanceof Error ? error.message : String(error)}); moved to ${aside}`)
    } catch {
      console.warn(`[paseo-docker] target store was unreadable and could not be moved aside`)
    }
    return emptyStore()
  }
}

function writeStore(file: StoreFile): void {
  const path = storePath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // Best effort: a filesystem without chmod still gets the 0600 creation mode.
  }
}

/* --------------------------------------------------------------- targets */

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function bool(value: unknown): boolean {
  return value === true
}

function port(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(number) && number >= 1 && number <= 65535 ? number : fallback
}

export function sanitizeTargets(input: unknown): DockerTarget[] {
  if (!Array.isArray(input)) return []
  const seen = new Set<string>()
  const out: DockerTarget[] = []
  for (const item of input) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    const name = text(raw.name)
    if (name === '' || !NAME_RE.test(name) || seen.has(name)) continue
    const kind = raw.kind === 'ssh' ? 'ssh' : 'local'
    const auth = raw.auth === 'key' || raw.auth === 'password' ? raw.auth : 'agent'
    const target: DockerTarget = {
      name,
      kind,
      book: text(raw.book),
      host: text(raw.host),
      port: port(raw.port, SSH_TARGET_DEFAULT_PORT),
      username: text(raw.username),
      auth,
      keyPath: text(raw.keyPath),
      password: text(raw.password),
      passphrase: text(raw.passphrase),
      agentForward: bool(raw.agentForward),
    }
    if (kind === 'ssh' && target.book === '' && (target.host === '' || target.username === '')) continue
    seen.add(name)
    out.push(target)
  }
  return out
}

export function sanitizeHostKeys(input: unknown): HostKeyRecord[] {
  if (!Array.isArray(input)) return []
  const merged = new Map<string, HostKeyRecord>()
  for (const item of input) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Record<string, unknown>
    const host = text(raw.host).toLowerCase()
    if (host === '') continue
    const portValue = port(raw.port, SSH_TARGET_DEFAULT_PORT)
    const list: string[] = []
    if (Array.isArray(raw.fingerprints)) {
      for (const value of raw.fingerprints) {
        if (typeof value === 'string' && value.trim() !== '') list.push(value.trim())
      }
    }
    if (typeof raw.fingerprint === 'string' && raw.fingerprint.trim() !== '') list.push(raw.fingerprint.trim())
    const key = `${host}:${portValue}`
    const existing = merged.get(key)
    if (existing === undefined) {
      merged.set(key, { host, port: portValue, fingerprints: [...new Set(list)] })
    } else {
      existing.fingerprints = [...new Set([...existing.fingerprints, ...list])]
    }
  }
  return [...merged.values()].filter(entry => entry.fingerprints.length > 0)
}

export function listTargets(): DockerTarget[] {
  return readStore().targets
}

export function listHostKeys(): HostKeyRecord[] {
  return readStore().hostKeys
}

export function summarizeTarget(target: DockerTarget): TargetSummary {
  return {
    name: target.name,
    kind: target.kind,
    book: target.book ?? '',
    host: target.host ?? '',
    port: target.port ?? SSH_TARGET_DEFAULT_PORT,
    username: target.username ?? '',
    auth: target.auth ?? 'agent',
    keyPath: target.keyPath ?? '',
    agentForward: target.agentForward === true,
    passwordSet: (target.password ?? '') !== '',
    passphraseSet: (target.passphrase ?? '') !== '',
  }
}

export function findTarget(name: string): DockerTarget | undefined {
  return listTargets().find(target => target.name === name)
}

/**
 * Save one target. Secrets are preserved when the incoming value is absent
 * or empty, so editing a name or port does not silently clear a password.
 * `clearPassword` / `clearPassphrase` are explicit deletions.
 */
export function saveTarget(input: DockerTarget & { clearPassword?: boolean; clearPassphrase?: boolean }): DockerTarget {
  const name = text(input.name)
  if (!NAME_RE.test(name)) throw new Error('target name must be 1-64 characters: letters, digits, dot, underscore or dash')
  const kind = input.kind === 'ssh' ? 'ssh' : 'local'
  if (kind === 'ssh' && text(input.book) === '' && (text(input.host) === '' || text(input.username) === '')) {
    throw new Error('an SSH target needs a connection-book entry or both host and username')
  }
  const file = readStore()
  const previous = file.targets.find(target => target.name === name)
  const password = input.clearPassword === true
    ? ''
    : (typeof input.password === 'string' && input.password !== '' ? input.password : previous?.password ?? '')
  const passphrase = input.clearPassphrase === true
    ? ''
    : (typeof input.passphrase === 'string' && input.passphrase !== '' ? input.passphrase : previous?.passphrase ?? '')
  const next: DockerTarget = {
    name,
    kind,
    book: text(input.book),
    host: text(input.host),
    port: port(input.port, SSH_TARGET_DEFAULT_PORT),
    username: text(input.username),
    auth: input.auth === 'key' || input.auth === 'password' ? input.auth : 'agent',
    keyPath: text(input.keyPath),
    password,
    passphrase,
    agentForward: bool(input.agentForward),
  }
  file.targets = previous === undefined
    ? [...file.targets, next]
    : file.targets.map(target => target.name === name ? next : target)
  writeStore(file)
  return next
}

export function deleteTarget(name: string): boolean {
  const file = readStore()
  const before = file.targets.length
  file.targets = file.targets.filter(target => target.name !== name)
  if (file.targets.length === before) return false
  writeStore(file)
  return true
}

export function findLocalTargetName(targets: readonly DockerTarget[]): string | undefined {
  return targets.find(target => target.kind === 'local')?.name
}

export function nextLocalTargetName(taken: readonly string[]): string | undefined {
  const used = new Set(taken)
  if (!used.has('local')) return 'local'
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `local-${index}`
    if (!used.has(candidate)) return candidate
  }
  return undefined
}

/* ------------------------------------------------------------ host keys */

export function hostKeyStore(): {
  get(host: string, port: number): string[] | undefined
  record(host: string, port: number, fingerprint: string): void
  remove(host: string, port: number): boolean
} {
  return {
    get(host, port_) {
      const key = host.trim().toLowerCase()
      const record = readStore().hostKeys.find(entry => entry.host === key && entry.port === port_)
      return record === undefined || record.fingerprints.length === 0 ? undefined : record.fingerprints
    },
    record(host, port_, fingerprint) {
      const key = host.trim().toLowerCase()
      const file = readStore()
      const existing = file.hostKeys.find(entry => entry.host === key && entry.port === port_)
      if (existing === undefined) {
        file.hostKeys.push({ host: key, port: port_, fingerprints: [fingerprint] })
      } else if (!existing.fingerprints.includes(fingerprint)) {
        existing.fingerprints.push(fingerprint)
      } else {
        return
      }
      writeStore(file)
    },
    remove(host, port_) {
      const key = host.trim().toLowerCase()
      const file = readStore()
      const before = file.hostKeys.length
      file.hostKeys = file.hostKeys.filter(entry => !(entry.host === key && entry.port === port_))
      if (file.hostKeys.length === before) return false
      writeStore(file)
      return true
    },
  }
}

/* ----------------------------------------------- paseo-ssh connection book */

export interface BookSpec {
  host: string
  port?: number
  username: string
  auth?: 'agent' | 'key' | 'password'
  keyPath?: string
  password?: string
  passphrase?: string
  agentForward?: boolean
  jump?: { host: string; port?: number; username?: string; auth?: 'agent' | 'key' | 'password'; keyPath?: string; password?: string; passphrase?: string }
  proxyCommand?: string
}

function splitHostPort(value: string): { host: string; port?: number } {
  const trimmed = value.trim()
  const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed)
  if (bracket !== null) return { host: bracket[1]!, port: bracket[2] === undefined ? undefined : Number(bracket[2]) }
  const lastColon = trimmed.lastIndexOf(':')
  if (lastColon > 0 && /^\d+$/.test(trimmed.slice(lastColon + 1))) {
    return { host: trimmed.slice(0, lastColon), port: Number(trimmed.slice(lastColon + 1)) }
  }
  return { host: trimmed }
}

/**
 * Read the installed paseo-ssh plugin's host store, if present. This is the
 * data-level reuse the DSH plugin had with dsh-tty: one connection book, two
 * consumers, no code dependency.
 */
export function readPaseoBooks(): Map<string, BookSpec> {
  const books = new Map<string, BookSpec>()
  const path = paseoBooksPath()
  if (!existsSync(path)) return books
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { hosts?: unknown }
    if (!Array.isArray(raw.hosts)) return books
    const firstPass: { alias: string; entry: Record<string, unknown> }[] = []
    for (const item of raw.hosts) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const alias = text(entry.alias)
      if (alias === '') continue
      firstPass.push({ alias, entry })
      const authRaw = typeof entry.auth === 'object' && entry.auth !== null ? entry.auth as Record<string, unknown> : {}
      const kind = authRaw.kind === 'key' || authRaw.kind === 'password' ? authRaw.kind : 'agent'
      const spec: BookSpec = {
        host: text(entry.host),
        port: port(entry.port, SSH_TARGET_DEFAULT_PORT),
        username: text(entry.user),
        auth: kind,
        agentForward: entry.forwardAgent === true,
      }
      if (kind === 'key' && text(authRaw.keyPath) !== '') spec.keyPath = text(authRaw.keyPath)
      if (kind === 'password' && text(authRaw.password) !== '') spec.password = text(authRaw.password)
      if (kind === 'key' && text(authRaw.passphrase) !== '') spec.passphrase = text(authRaw.passphrase)
      if (text(entry.proxyCommand) !== '') spec.proxyCommand = text(entry.proxyCommand)
      books.set(alias, spec)
    }
    // Resolve ProxyJump aliases in a second pass, now that every alias is known.
    for (const { alias, entry } of firstPass) {
      const spec = books.get(alias)
      if (spec === undefined) continue
      const jumps = Array.isArray(entry.proxyJump) ? entry.proxyJump.filter((value): value is string => typeof value === 'string') : []
      const hop = jumps[0]
      if (hop === undefined || hop.trim() === '') continue
      const viaAlias = books.get(hop.trim())
      if (viaAlias !== undefined) {
        spec.jump = { host: viaAlias.host, port: viaAlias.port, username: viaAlias.username, auth: viaAlias.auth, keyPath: viaAlias.keyPath, password: viaAlias.password, passphrase: viaAlias.passphrase }
        continue
      }
      const [userPart, rest] = hop.includes('@') ? [hop.slice(0, hop.indexOf('@')), hop.slice(hop.indexOf('@') + 1)] : ['', hop]
      const parsed = splitHostPort(rest)
      spec.jump = {
        host: parsed.host,
        port: parsed.port,
        username: userPart === '' ? spec.username : userPart,
      }
    }
  } catch {
    // A corrupt sibling store is not this plugin's failure; the target simply
    // reports that its connection-book entry is missing.
  }
  return books
}

/* ------------------------------------------------ credential references */

/** Parse `refs:` from `$PASEO_HOME/.credentials.yaml` (top-level simple map). */
function fileRefs(): Record<string, string> {
  const path = join(paseoHome(), '.credentials.yaml')
  if (!existsSync(path)) return {}
  const out: Record<string, string> = {}
  let inRefs = false
  try {
    for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
      if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
      if (!inRefs) continue
      if (/^\S/.test(line)) { inRefs = false; continue }
      const match = /^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line)
      if (match === null) continue
      let value = match[2]!.trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      if (value !== '') out[match[1]!] = value
    }
  } catch {
    return {}
  }
  return out
}

function dotenvValue(name: string): string | undefined {
  for (const path of [join(paseoHome(), '.env')]) {
    if (!existsSync(path)) continue
    try {
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
        if (match === null || match[1] !== name) continue
        let value = match[2]!.trim()
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1)
        }
        return value
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Resolve a credential reference or literal. `env:NAME` reads the Paseo
 * credentials file, then the daemon environment, then `$PASEO_HOME/.env`.
 * Any other value is a literal and is returned unchanged.
 */
export function resolveSecretValue(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (!value.startsWith('env:')) return value
  const name = value.slice(4)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`invalid credential reference "${value}": use env:NAME with letters, digits and underscore`)
  }
  const fromFile = fileRefs()[name]
  if (fromFile !== undefined) return fromFile
  const fromEnv = process.env[name]
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  const fromDotenv = dotenvValue(name)
  if (fromDotenv !== undefined && fromDotenv !== '') return fromDotenv
  throw new Error(`credential reference ${name} is not set (checked $PASEO_HOME/.credentials.yaml, the daemon environment and $PASEO_HOME/.env)`)
}

/** Whether the store file exists and is readable; used by diagnostics only. */
export function storeReady(): boolean {
  try {
    return existsSync(storePath()) && statSync(storePath()).isFile()
  } catch {
    return false
  }
}
