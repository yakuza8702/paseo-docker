/**
 * Out-of-band capability grants.
 *
 * The two capability switches in settings are NOT self-authorizing. Turning
 * one on only expresses intent; the capability is effective when the daemon
 * also sees one of:
 *
 *   - a launch environment variable (`PASEO_DOCKER_ALLOW_MUTATIONS=1` or
 *     `PASEO_DOCKER_ALLOW_EXEC=1`), or
 *   - a persistent grant written after the operator ran a one-time command on
 *     the daemon host.
 *
 * The in-place command writes a nonce to a private confirmation directory.
 * The plugin polls that file, then writes a 0600 grant record. This is the
 * Paseo equivalent of the DSH plugin's elevation layer: a client that can
 * write settings still cannot grant itself root-equivalent Docker access.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

import { dindProfile } from './scope'
import { paseoHome } from './store'

export type Capability = 'allowMutations' | 'allowExec'

const ENV_NAMES: Record<Capability, string> = {
  allowMutations: 'PASEO_DOCKER_ALLOW_MUTATIONS',
  allowExec: 'PASEO_DOCKER_ALLOW_EXEC',
}

const PENDING_TTL_MS = 10 * 60 * 1000

interface GrantRecord {
  capability: Capability
  grantedAt: string
}

interface GrantFile {
  version: 1
  grants: GrantRecord[]
}

interface Pending {
  nonce: string
  expiresAt: number
  command: string
  confirmPath: string
}

const pending = new Map<string, Pending>()

/** Stable file slot and the identity of the SSH connection approved in it. */
export interface SshGrantScope {
  slot: string
  identity: string
}

function pluginDir(): string {
  return join(paseoHome(), 'plugin-paseo-docker')
}

/**
 * The DinD profile keeps its grants in a separate file. A grant provisioned by
 * the DinD compose profile can therefore never authorize SSH targets when the
 * same Paseo home is later started without that profile.
 */
export function grantsPath(scope?: SshGrantScope): string {
  if (scope !== undefined) return join(pluginDir(), 'grants-ssh', `${scope.slot}.json`)
  return join(pluginDir(), dindProfile() ? 'grants-dind.json' : 'grants.json')
}

function confirmDir(scope?: SshGrantScope): string {
  if (scope !== undefined) return join(pluginDir(), 'grant-confirm-ssh', scope.slot)
  return join(pluginDir(), dindProfile() ? 'grant-confirm-dind' : 'grant-confirm')
}

function pendingKey(capability: Capability, scope?: SshGrantScope): string {
  return `${grantsPath(scope)}:${scope?.identity ?? ''}:${capability}`
}

function envGranted(capability: Capability): boolean {
  const raw = process.env[ENV_NAMES[capability]]
  if (raw === undefined) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

function readGrants(scope?: SshGrantScope): GrantFile {
  const path = grantsPath(scope)
  if (!existsSync(path)) return { version: 1, grants: [] }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<GrantFile> & { identity?: string }
    if (scope !== undefined && raw.identity !== scope.identity) return { version: 1, grants: [] }
    const grants = Array.isArray(raw.grants)
      ? raw.grants
        .filter((entry): entry is GrantRecord => typeof entry === 'object' && entry !== null
          && ((entry as GrantRecord).capability === 'allowMutations' || (entry as GrantRecord).capability === 'allowExec'))
        .map(entry => ({ capability: entry.capability, grantedAt: typeof entry.grantedAt === 'string' ? entry.grantedAt : '' }))
      : []
    return { version: 1, grants }
  } catch {
    return { version: 1, grants: [] }
  }
}

function writeGrants(file: GrantFile, scope?: SshGrantScope): void {
  const path = grantsPath(scope)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(scope === undefined ? file : { ...file, identity: scope.identity }, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, path)
  try {
    chmodSync(path, 0o600)
  } catch {
    // Best effort.
  }
}

export interface GrantState {
  capability: Capability
  granted: boolean
  source: 'env' | 'file' | null
  grantedAt: string | null
  pendingCommand: string | null
  expiresAt: string | null
  envName: string
}

export function grantState(capability: Capability, scope?: SshGrantScope): GrantState {
  const envName = scope === undefined ? ENV_NAMES[capability] : ''
  if (scope === undefined && envGranted(capability)) {
    return { capability, granted: true, source: 'env', grantedAt: null, pendingCommand: null, expiresAt: null, envName: ENV_NAMES[capability] }
  }
  const record = readGrants(scope).grants.find(entry => entry.capability === capability)
  if (record !== undefined) {
    return { capability, granted: true, source: 'file', grantedAt: record.grantedAt, pendingCommand: null, expiresAt: null, envName }
  }
  const waiting = pending.get(pendingKey(capability, scope))
  return {
    capability,
    granted: false,
    source: null,
    grantedAt: null,
    pendingCommand: waiting === undefined ? null : waiting.command,
    expiresAt: waiting === undefined ? null : new Date(waiting.expiresAt).toISOString(),
    envName,
  }
}

export function capabilityGranted(capability: Capability, scope?: SshGrantScope): boolean {
  return grantState(capability, scope).granted
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function beginGrant(capability: Capability, scope?: SshGrantScope): GrantState {
  const state = grantState(capability, scope)
  if (state.granted) return state
  const nonce = randomBytes(16).toString('hex')
  const dir = confirmDir(scope)
  const confirmPath = join(dir, `${scope === undefined ? '' : `${scope.identity}.`}${capability}.confirm`)
  const expiresAt = Date.now() + PENDING_TTL_MS
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const command = `umask 077 && mkdir -p ${shellQuote(dir)} && printf '%s' ${shellQuote(nonce)} > ${shellQuote(confirmPath)}`
  pending.set(pendingKey(capability, scope), { nonce, expiresAt, command, confirmPath })
  return grantState(capability, scope)
}

/**
 * Poll a pending grant. A matching confirmation file completes the grant and
 * is removed. Expired or malformed files are discarded. Safe to call often.
 */
export function checkGrant(capability: Capability, scope?: SshGrantScope): GrantState {
  const key = pendingKey(capability, scope)
  const state = grantState(capability, scope)
  if (state.granted) {
    pending.delete(key)
    return state
  }
  const waiting = pending.get(key)
  if (waiting === undefined) return state
  if (Date.now() > waiting.expiresAt) {
    pending.delete(key)
    try { rmSync(waiting.confirmPath, { force: true }) } catch { /* best effort */ }
    return grantState(capability, scope)
  }
  try {
    if (existsSync(waiting.confirmPath)) {
      const value = readFileSync(waiting.confirmPath, 'utf8').trim()
      rmSync(waiting.confirmPath, { force: true })
      if (value === waiting.nonce) {
        const file = readGrants(scope)
        file.grants = file.grants.filter(entry => entry.capability !== capability)
        file.grants.push({ capability, grantedAt: new Date().toISOString() })
        writeGrants(file, scope)
        pending.delete(key)
        console.log(`[paseo-docker] grant loaded capability=${capability} source=file scope=${scope === undefined ? (dindProfile() ? 'dind' : 'default') : 'ssh'}`)
      }
    }
  } catch {
    // A missing or unreadable confirmation file is just "not yet".
  }
  return grantState(capability, scope)
}

export function revokeGrant(capability: Capability, scope?: SshGrantScope): GrantState {
  const key = pendingKey(capability, scope)
  const waiting = pending.get(key)
  pending.delete(key)
  if (waiting !== undefined) rmSync(waiting.confirmPath, { force: true })
  const file = readGrants(scope)
  const before = file.grants.length
  file.grants = file.grants.filter(entry => entry.capability !== capability)
  if (file.grants.length !== before) writeGrants(file, scope)
  return grantState(capability, scope)
}

/** Removing or replacing a saved SSH record invalidates its pending and stored grants. */
export function clearSshGrants(slot: string): void {
  const scope = { slot, identity: '' }
  const path = grantsPath(scope)
  for (const key of pending.keys()) if (key.startsWith(`${path}:`)) pending.delete(key)
  rmSync(confirmDir(scope), { recursive: true, force: true })
  rmSync(path, { force: true })
}

/** Startup log for grants already on disk, matching the DSH elevation log. */
export function logLoadedGrants(): void {
  const profile = dindProfile() ? 'dind' : 'default'
  for (const capability of ['allowMutations', 'allowExec'] as const) {
    const state = grantState(capability)
    if (state.source === 'file') {
      console.log(`[paseo-docker] grant loaded capability=${capability} source=file profile=${profile} grantedAt=${state.grantedAt ?? ''}`)
    } else if (state.source === 'env') {
      console.log(`[paseo-docker] grant loaded capability=${capability} source=env profile=${profile}`)
    }
  }
}
