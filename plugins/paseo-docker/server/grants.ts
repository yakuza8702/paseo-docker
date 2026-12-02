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
import { join } from 'node:path'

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

const pending = new Map<Capability, Pending>()

function pluginDir(): string {
  return join(paseoHome(), 'plugin-paseo-docker')
}

/**
 * The DinD profile keeps its grants in a separate file. A grant provisioned by
 * the DinD compose profile can therefore never authorize SSH targets when the
 * same Paseo home is later started without that profile.
 */
export function grantsPath(): string {
  return join(pluginDir(), dindProfile() ? 'grants-dind.json' : 'grants.json')
}

function confirmDir(): string {
  return join(pluginDir(), dindProfile() ? 'grant-confirm-dind' : 'grant-confirm')
}

function envGranted(capability: Capability): boolean {
  const raw = process.env[ENV_NAMES[capability]]
  if (raw === undefined) return false
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

function readGrants(): GrantFile {
  const path = grantsPath()
  if (!existsSync(path)) return { version: 1, grants: [] }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<GrantFile>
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

function writeGrants(file: GrantFile): void {
  mkdirSync(pluginDir(), { recursive: true, mode: 0o700 })
  const path = grantsPath()
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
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

export function grantState(capability: Capability): GrantState {
  if (envGranted(capability)) {
    return { capability, granted: true, source: 'env', grantedAt: null, pendingCommand: null, expiresAt: null, envName: ENV_NAMES[capability] }
  }
  const record = readGrants().grants.find(entry => entry.capability === capability)
  if (record !== undefined) {
    return { capability, granted: true, source: 'file', grantedAt: record.grantedAt, pendingCommand: null, expiresAt: null, envName: ENV_NAMES[capability] }
  }
  const waiting = pending.get(capability)
  return {
    capability,
    granted: false,
    source: null,
    grantedAt: null,
    pendingCommand: waiting === undefined ? null : waiting.command,
    expiresAt: waiting === undefined ? null : new Date(waiting.expiresAt).toISOString(),
    envName: ENV_NAMES[capability],
  }
}

export function capabilityGranted(capability: Capability): boolean {
  return grantState(capability).granted
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function commandFor(capability: Capability, nonce: string, confirmPath: string): string {
  return `umask 077 && mkdir -p ${shellQuote(confirmDir())} && printf '%s' ${shellQuote(nonce)} > ${shellQuote(confirmPath)}`
}

export function beginGrant(capability: Capability): GrantState {
  if (envGranted(capability)) return grantState(capability)
  if (readGrants().grants.some(entry => entry.capability === capability)) return grantState(capability)
  const nonce = randomBytes(16).toString('hex')
  const confirmPath = join(confirmDir(), `${capability}.confirm`)
  const expiresAt = Date.now() + PENDING_TTL_MS
  mkdirSync(confirmDir(), { recursive: true, mode: 0o700 })
  const command = commandFor(capability, nonce, confirmPath)
  pending.set(capability, { nonce, expiresAt, command, confirmPath })
  return grantState(capability)
}

/**
 * Poll a pending grant. A matching confirmation file completes the grant and
 * is removed. Expired or malformed files are discarded. Safe to call often.
 */
export function checkGrant(capability: Capability): GrantState {
  if (envGranted(capability)) {
    pending.delete(capability)
    return grantState(capability)
  }
  if (readGrants().grants.some(entry => entry.capability === capability)) {
    pending.delete(capability)
    return grantState(capability)
  }
  const waiting = pending.get(capability)
  if (waiting === undefined) return grantState(capability)
  if (Date.now() > waiting.expiresAt) {
    pending.delete(capability)
    try { rmSync(waiting.confirmPath, { force: true }) } catch { /* best effort */ }
    return grantState(capability)
  }
  try {
    if (existsSync(waiting.confirmPath)) {
      const value = readFileSync(waiting.confirmPath, 'utf8').trim()
      rmSync(waiting.confirmPath, { force: true })
      if (value === waiting.nonce) {
        const file = readGrants()
        file.grants = file.grants.filter(entry => entry.capability !== capability)
        file.grants.push({ capability, grantedAt: new Date().toISOString() })
        writeGrants(file)
        pending.delete(capability)
        console.log(`[paseo-docker] grant loaded capability=${capability} source=file profile=${dindProfile() ? 'dind' : 'default'}`)
      }
    }
  } catch {
    // A missing or unreadable confirmation file is just "not yet".
  }
  return grantState(capability)
}

export function revokeGrant(capability: Capability): GrantState {
  pending.delete(capability)
  const file = readGrants()
  const before = file.grants.length
  file.grants = file.grants.filter(entry => entry.capability !== capability)
  if (file.grants.length !== before) writeGrants(file)
  return grantState(capability)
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
