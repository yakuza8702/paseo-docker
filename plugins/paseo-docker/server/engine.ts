/**
 * Target resolution and the small orchestration layer above DockerApi.
 *
 * One target is either the daemon machine (local Docker CLI) or an SSH host
 * (pooled ssh2 exec channel). Every operation resolves its target fresh, so a
 * changed connection-book entry, credential reference or setting reaches the
 * next call without a restart.
 */

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { delimiter, join } from 'node:path'

/* The settings shape the engine consumes. Kept structural so this module does
 * not pull the client/server settings package into the unit-test build. */
export interface EngineSettings {
  enabled: boolean
  announceToAgent: boolean
  dockerBin: string
  allowMutations: boolean
  allowExec: boolean
  execTimeoutSec: number
  pollIntervalSec: number
  logTailDefault: number
  maxOutputKb: number
  allowProxyCommand: boolean
}
import type {
  ActionResult,
  AttentionItem,
  ContainerDetail,
  ContainerEvent,
  ContainerStats,
  ContainerSummary,
  DockerTarget,
  ExecResult,
  ImageDetail,
  ImageHistoryEntry,
  ImageSummary,
  LogGrepResult,
  LogsResult,
  NetworkDetail,
  NetworkSummary,
  ProbeResult,
  PullResult,
  VolumeDetail,
  VolumeSummary,
} from '../shared/types'
import { DIND_DOCKER_BIN, dindLocalEndpoint } from './dind'
import { DockerApi, assertBin, assertSince, createRemoteExec, createRunner } from './docker'
import { capabilityGranted, clearSshGrants, type Capability, type SshGrantScope } from './grants'
import { assertTargetAllowed, dindProfile, filterTargets } from './scope'
import type { BookSpec } from './store'
import {
  deleteTarget as deleteTargetRecord,
  findLocalTargetName,
  findTarget,
  hostKeyStore,
  listTargets,
  nextLocalTargetName,
  readPaseoBooks,
  resolveSecretValue,
  saveTarget as saveTargetRecord,
  summarizeTarget,
} from './store'

const AGGREGATE_CONCURRENCY = 4
const AGGREGATE_BUDGET_MS = 90_000

export interface ResolvedApi {
  api: DockerApi
  target: DockerTarget
  label: string
  /** Dispose the remote signal binding, when one was created. */
  dispose(): void
}

function loggerFor(engineName: string): { info(message: string): void; warn(message: string): void } {
  return {
    info(message: string) { console.log(`[paseo-docker] ${message}`) },
    warn(message: string) { console.warn(`[paseo-docker] ${message}`) },
  }
}

export class DockerEngine {
  private readonly logger = loggerFor('docker')
  private readonly remote = createRemoteExec(this.logger, hostKeyStore(), {
    proxyCommandAllowed: () => this.current.allowProxyCommand === true,
  })
  private current: EngineSettings

  constructor(initial: EngineSettings) {
    this.current = initial
  }

  setSettings(settings: EngineSettings): void {
    this.current = settings
  }

  get settings(): EngineSettings {
    return this.current
  }

  dispose(): void {
    this.remote.disposeAll()
  }

  /* ------------------------------------------------------------- targets */

  targets(): DockerTarget[] {
    return filterTargets(listTargets())
  }

  /**
   * Persist a target. Under the local-only scope an SSH target is refused, and
   * a local target may not replace a hidden SSH record with the same name.
   */
  saveTarget(input: DockerTarget & { clearPassword?: boolean; clearPassphrase?: boolean }): DockerTarget {
    assertTargetAllowed(input)
    const existing = findTarget(input.name.trim())
    if (existing !== undefined) assertTargetAllowed(existing)
    const saved = saveTargetRecord(input)
    if (existing?.kind === 'ssh' && JSON.stringify(summarizeTarget(existing)) !== JSON.stringify(summarizeTarget(saved))) {
      clearSshGrants(this.targetSlot(existing.name))
    }
    return saved
  }

  /** Delete a target; a hidden SSH record is not removable under local-only scope. */
  deleteTarget(name: string): boolean {
    const existing = findTarget(name)
    if (existing !== undefined) assertTargetAllowed(existing)
    if (existing?.kind === 'ssh') clearSshGrants(this.targetSlot(existing.name))
    return deleteTargetRecord(name)
  }

  /**
   * Ensure a local target exists, reserving names from all saved targets.
   */
  ensureLocalTarget(): { name: string; created: boolean } {
    const all = listTargets()
    const existing = findLocalTargetName(all)
    if (existing !== undefined) return { name: existing, created: false }
    const name = nextLocalTargetName(all.map(target => target.name))
    if (name === undefined) throw new Error('cannot pick a free name for the local target (tried local, local-2 … local-999)')
    this.saveTarget({ name, kind: 'local', port: 22, auth: 'agent' })
    return { name, created: true }
  }

  books(): Map<string, BookSpec> {
    return readPaseoBooks()
  }

  pickTarget(name?: string): DockerTarget {
    let targets = this.targets()
    const wanted = name?.trim() ?? ''
    if (wanted === '' || wanted === '*') {
      if (wanted === '*') throw new Error('`*` is only supported by docker_ps and docker_attention')
      // Preserve the implicit local default when SSH diagnostics are added.
      if (dindProfile()) {
        const local = targets.filter(target => target.kind === 'local')
        if (local.length > 0) targets = local
      }
      if (targets.length === 1) {
        const only = targets[0]!
        assertTargetAllowed(only)
        return only
      }
      if (targets.length === 0) throw new Error('no Docker targets are configured. Use "Connect local" in the Docker settings screen, or docker_connect_local')
      throw new Error(`several Docker targets are configured; pass one of: ${targets.map(target => target.name).join(', ')}`)
    }
    const target = targets.find(entry => entry.name === wanted)
    if (target === undefined) throw new Error(`unknown Docker target "${wanted}"; available: ${targets.map(entry => entry.name).join(', ')}`)
    assertTargetAllowed(target)
    return target
  }

  private sshSpec(target: DockerTarget, books: Map<string, BookSpec>): any {
    if (target.kind !== 'ssh') throw new Error(`target ${target.name} is not an SSH target`)
    const bookName = (target.book ?? '').trim()
    if (bookName !== '') {
      const entry = books.get(bookName)
      if (entry === undefined) {
        throw new Error(`target ${target.name} references connection-book entry "${bookName}", but paseo-ssh has no such entry. Add it in the SSH screen, or use inline SSH fields`)
      }
      const spec: any = {
        host: entry.host,
        port: entry.port,
        username: entry.username,
        auth: entry.auth,
        keyPath: entry.keyPath,
        agentForward: entry.agentForward,
      }
      if (entry.password !== undefined) spec.password = resolveSecretValue(entry.password)
      if (entry.passphrase !== undefined) spec.passphrase = resolveSecretValue(entry.passphrase)
      if (entry.jump !== undefined) spec.jump = entry.jump
      if (entry.proxyCommand !== undefined) spec.proxyCommand = entry.proxyCommand
      return spec
    }
    const host = (target.host ?? '').trim()
    const username = (target.username ?? '').trim()
    if (host === '' || username === '') throw new Error(`target ${target.name} needs host and username (or a connection-book entry)`)
    const spec: any = {
      host,
      port: target.port ?? 22,
      username,
      auth: target.auth ?? 'agent',
      agentForward: target.agentForward === true,
    }
    if ((spec.auth === 'key' || spec.auth === 'password') && (target.keyPath ?? '') !== '') spec.keyPath = target.keyPath
    if (spec.auth === 'password') {
      const password = resolveSecretValue(target.password)
      if (password === undefined) throw new Error(`target ${target.name} uses password auth but no password is set`)
      spec.password = password
    }
    if (spec.auth === 'key' && (target.passphrase ?? '') !== '') {
      const passphrase = resolveSecretValue(target.passphrase)
      if (passphrase !== undefined) spec.passphrase = passphrase
    }
    return spec
  }

  private targetSlot(name: string): string {
    return createHash('sha256').update(name).digest('hex')
  }

  private sshBin(): string {
    return dindProfile() ? 'docker' : assertBin(this.current.dockerBin)
  }

  private scopeForSpec(name: string, spec: any): SshGrantScope {
    const endpoint = ({ host, port, username, auth, keyPath }: typeof spec) => ({ host, port, username, auth, keyPath })
    const identity = JSON.stringify({
      name, bin: this.sshBin(), endpoint: endpoint(spec), agentForward: spec.agentForward,
      ...(spec.jump === undefined ? {} : { jump: endpoint(spec.jump) }),
      proxyCommand: spec.proxyCommand,
    })
    return { slot: this.targetSlot(name), identity: createHash('sha256').update(identity).digest('hex') }
  }

  sshGrantScope(name: string): SshGrantScope {
    const target = this.pickTarget(name)
    return this.scopeForSpec(target.name, this.sshSpec(target, this.books()))
  }

  sshCapabilities(name: string): { allowMutations: boolean; allowExec: boolean } {
    try {
      const scope = this.sshGrantScope(name)
      return { allowMutations: capabilityGranted('allowMutations', scope), allowExec: capabilityGranted('allowExec', scope) }
    } catch {
      return { allowMutations: false, allowExec: false }
    }
  }

  toolCapabilities(): { allowMutations: boolean; allowExec: boolean } {
    const capabilities = { allowMutations: this.current.allowMutations, allowExec: this.current.allowExec }
    for (const target of this.targets()) {
      if (target.kind !== 'ssh') continue
      const ssh = this.sshCapabilities(target.name)
      capabilities.allowMutations ||= ssh.allowMutations
      capabilities.allowExec ||= ssh.allowExec
    }
    return capabilities
  }

  requireCapability(name: string | undefined, capability: Capability): DockerTarget {
    const target = this.pickTarget(name)
    if (target.kind === 'ssh') {
      const scope = this.scopeForSpec(target.name, this.sshSpec(target, this.books()))
      this.requireSshGrant(target.name, scope, capability)
    } else if (!this.current[capability] || !capabilityGranted(capability)) {
      throw new Error(`The local Docker target requires ${capability === 'allowExec' ? 'Allow exec' : 'Allow changes'} and a host grant in Settings → Plugins → Docker.`)
    }
    return target
  }

  private requireSshGrant(name: string, scope: SshGrantScope, capability: Capability): void {
    if (!capabilityGranted(capability, scope)) {
      throw new Error(`SSH target "${name}" requires its own ${capability === 'allowExec' ? 'Allow exec' : 'Allow changes'} grant in Settings → Plugins → Docker.`)
    }
  }

  /** Build one API bound to a target, with limits from the current settings. */
  apiFor(name?: string, signal?: AbortSignal): ResolvedApi {
    if (this.current.enabled === false) {
      throw new Error('The Docker plugin is disabled. Turn on "Plugin enabled" in Settings → Plugins → Docker.')
    }
    const target = this.pickTarget(name)
    const books = this.books()
    const resolved = target.kind === 'ssh'
      ? { name: target.name, kind: 'ssh' as const, spec: this.sshSpec(target, books) }
      : { name: target.name, kind: 'local' as const }
    const pinnedLocal = target.kind === 'local' && dindProfile()
    const localPin = pinnedLocal ? dindLocalEndpoint() : undefined
    const bin = pinnedLocal ? DIND_DOCKER_BIN : target.kind === 'ssh' ? this.sshBin() : assertBin(this.current.dockerBin)
    const scope = resolved.kind === 'ssh' ? this.scopeForSpec(resolved.name, resolved.spec) : undefined
    const runner = createRunner({
      target: resolved,
      remote: this.remote,
      logger: this.logger,
      signal,
      authorizeSsh: scope === undefined ? undefined : (capability: Capability) => this.requireSshGrant(target.name, scope, capability),
      ...(localPin === undefined ? {} : { localPin }),
    })
    const api = new DockerApi(runner, bin, {
      timeoutMs: this.current.execTimeoutSec * 1000,
      maxBytes: this.current.maxOutputKb * 1024,
    })
    return {
      api,
      target,
      label: runner.label,
      dispose() { /* signal is owned by the caller */ },
    }
  }

  /* -------------------------------------------------------------- probes */

  async probe(name?: string): Promise<ProbeResult> {
    const resolved = this.apiFor(name)
    const result = await resolved.api.probe() as ProbeResult
    if (!result.ok && resolved.target.kind === 'local') {
      const pinnedLocal = dindProfile()
      const bin = pinnedLocal ? DIND_DOCKER_BIN : this.current.dockerBin
      result.error = describeLocalProbeFailure(result.error ?? '', bin, {
        timedOut: result.timedOut,
        ...(pinnedLocal ? {} : { alternativeCli: findAlternativeLocalCli(this.current.dockerBin)[0] }),
      })
    }
    return result
  }

  /* ---------------------------------------------------------- containers */

  async containers(name: string | undefined, all: boolean): Promise<ContainerSummary[]> {
    return await this.apiFor(name).api.listContainers(all) as ContainerSummary[]
  }

  async containersAcrossTargets(all: boolean): Promise<{ target: string; label: string; ok: boolean; error?: string; data?: ContainerSummary[] }[]> {
    return await this.aggregate(async resolved => {
      const data = await resolved.api.listContainers(all) as ContainerSummary[]
      return { target: resolved.target.name, label: resolved.label, ok: true, data }
    })
  }

  async attention(name: string | undefined, limit?: number): Promise<{
    items: AttentionItem[]
    total: number
    truncated: boolean
    degraded: boolean
  }> {
    return await this.apiFor(name).api.attention({ limit }) as {
      items: AttentionItem[]
      total: number
      truncated: boolean
      degraded: boolean
    }
  }

  async attentionAcrossTargets(limit?: number): Promise<{ target: string; label: string; ok: boolean; error?: string; data?: unknown }[]> {
    return await this.aggregate(async resolved => {
      const data = await resolved.api.attention({ limit })
      return { target: resolved.target.name, label: resolved.label, ok: true, data }
    })
  }

  async inspect(name: string | undefined, id: string): Promise<ContainerDetail[]> {
    return await this.apiFor(name).api.inspect([id]) as ContainerDetail[]
  }

  async stats(name: string | undefined, ids: string[]): Promise<ContainerStats[]> {
    return await this.apiFor(name).api.stats(ids) as ContainerStats[]
  }

  async logs(name: string | undefined, id: string, options: Record<string, unknown>): Promise<LogsResult> {
    const checked = { ...options }
    if (typeof checked.since === 'string' && checked.since.trim() !== '') checked.since = assertSince(checked.since)
    if (typeof checked.until === 'string' && checked.until.trim() !== '') checked.until = assertSince(checked.until)
    return await this.apiFor(name).api.logs(id, checked) as LogsResult
  }

  async logsGrep(name: string | undefined, id: string, options: Record<string, unknown>): Promise<LogGrepResult> {
    const checked = { ...options }
    if (typeof checked.since === 'string' && checked.since.trim() !== '') checked.since = assertSince(checked.since)
    if (typeof checked.until === 'string' && checked.until.trim() !== '') checked.until = assertSince(checked.until)
    return await this.apiFor(name).api.logsGrep(id, checked) as LogGrepResult
  }

  async events(name: string | undefined, since: string): Promise<ContainerEvent[]> {
    return await this.apiFor(name).api.events(since) as ContainerEvent[]
  }

  async action(name: string | undefined, action: 'start' | 'stop' | 'restart' | 'remove', id: string): Promise<ActionResult> {
    return await this.apiFor(name).api.action({ action, id }) as ActionResult
  }

  async exec(name: string | undefined, id: string, command: string, timeoutSec?: number): Promise<ExecResult> {
    return await this.apiFor(name).api.exec(id, command, (timeoutSec ?? this.current.execTimeoutSec) * 1000) as ExecResult
  }

  /* -------------------------------------------------------------- images */

  async images(name?: string): Promise<ImageSummary[]> {
    return await this.apiFor(name).api.images() as ImageSummary[]
  }

  async imageInspect(name: string | undefined, ref: string): Promise<{ ref: string; detail: ImageDetail; history: ImageHistoryEntry[]; historyError: string | null }> {
    return await this.apiFor(name).api.imageInspect(ref)
  }

  async imageRemove(name: string | undefined, ref: string): Promise<{ ref: string; message: string }> {
    return await this.apiFor(name).api.imageRemove(ref)
  }

  async imagePrune(name?: string): Promise<{ message: string }> {
    return await this.apiFor(name).api.imagePrune()
  }

  async pullSnapshot(name: string | undefined, ref: string, timeoutSec?: number): Promise<PullResult> {
    return await this.apiFor(name).api.pull(ref, (timeoutSec ?? 600) * 1000) as PullResult
  }

  /* ------------------------------------------------------------ networks */

  async networks(name?: string): Promise<NetworkSummary[]> {
    return await this.apiFor(name).api.networks() as NetworkSummary[]
  }

  async networkInspect(name: string | undefined, network: string): Promise<{ name: string; detail: NetworkDetail }> {
    return await this.apiFor(name).api.networkInspect(network)
  }

  async networkRemove(name: string | undefined, network: string): Promise<{ name: string; message: string }> {
    return await this.apiFor(name).api.networkRemove(network)
  }

  async networkPrune(name?: string): Promise<{ message: string }> {
    return await this.apiFor(name).api.networkPrune()
  }

  /* ------------------------------------------------------------- volumes */

  async disk(name?: string): Promise<{ type: string; totalCount: number | null; activeCount: number | null; size: string; reclaimable: string }[]> {
    return await this.apiFor(name).api.disk() as { type: string; totalCount: number | null; activeCount: number | null; size: string; reclaimable: string }[]
  }

  async volumes(name?: string): Promise<VolumeSummary[]> {
    return await this.apiFor(name).api.volumes() as VolumeSummary[]
  }

  async volumeInspect(name: string | undefined, volume: string): Promise<{ name: string; detail: VolumeDetail }> {
    return await this.apiFor(name).api.volumeInspect(volume)
  }

  async volumeRemove(name: string | undefined, volume: string): Promise<{ name: string; message: string }> {
    return await this.apiFor(name).api.volumeRemove(volume)
  }

  async volumePrune(name?: string): Promise<{ message: string }> {
    return await this.apiFor(name).api.volumePrune()
  }

  /* ----------------------------------------------------------- connect local */

  async connectLocal(): Promise<{
    name: string
    kind: 'local'
    created: boolean
    saved: boolean
    reachable: boolean
    serverVersion: string | null
    message: string
  }> {
    const ensured = this.ensureLocalTarget()
    const name = ensured.name
    const created = ensured.created
    let reachable = false
    let serverVersion: string | null = null
    let message: string
    try {
      const probe = await this.probe(name)
      reachable = probe.ok
      serverVersion = probe.serverVersion
      message = probe.ok
        ? `Docker ${probe.serverVersion ?? 'daemon'} is reachable on this machine.`
        : probe.error ?? 'the Docker CLI did not answer'
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    return { name, kind: 'local', created, saved: true, reachable, serverVersion, message }
  }

  /* ------------------------------------------------------------ aggregate */

  private async aggregate<T extends { target: string; label: string; ok: boolean; error?: string }>(
    run: (resolved: ResolvedApi) => Promise<T>,
  ): Promise<T[]> {
    const targets = this.targets()
    if (targets.length === 0) throw new Error('no Docker targets are configured. Use "Connect local" in the Docker settings screen, or docker_connect_local')
    const results: T[] = []
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const index = cursor
        cursor += 1
        const target = targets[index]!
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), AGGREGATE_BUDGET_MS)
        try {
          const resolved = this.apiFor(target.name, controller.signal)
          results[index] = await run(resolved)
        } catch (error) {
          results[index] = {
            target: target.name,
            label: target.kind === 'local' ? `local (${target.name})` : `${target.username ?? ''}@${target.host ?? target.book ?? ''}`,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          } as T
        } finally {
          clearTimeout(timer)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(AGGREGATE_CONCURRENCY, targets.length) }, worker))
    return results
  }

  /* --------------------------------------------------------------- helpers */

  targetSummaries(): ReturnType<typeof summarizeTarget>[] {
    return this.targets().map(summarizeTarget)
  }
}

/** Find another container CLI on PATH (read-only hint; never rewrites dockerBin). */
export function findAlternativeLocalCli(bin: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const base = bin.split(/[\\/]/).pop()?.toLowerCase() ?? bin.toLowerCase()
  const path = env.PATH ?? ''
  const extensions = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')
    : ['']
  const found: string[] = []
  for (const candidate of ['docker', 'podman', 'nerdctl']) {
    if (candidate === base) continue
    for (const directory of path.split(delimiter)) {
      if (directory === '') continue
      for (const extension of extensions) {
        if (existsSync(join(directory, candidate + extension.toLowerCase())) || existsSync(join(directory, candidate + extension))) {
          found.push(candidate)
          break
        }
      }
      if (found.includes(candidate)) break
    }
  }
  return found
}

export function isLocalCliMissing(raw: string): boolean {
  return /ENOENT|not found|cannot execute|spawn .* ENOENT/i.test(raw)
}

/**
 * Turn a failed local probe into an actionable sentence, by cause rather than
 * by echoing "exit status 1".
 */
export function describeLocalProbeFailure(
  raw: string,
  bin = 'docker',
  hint: { timedOut?: boolean; alternativeCli?: string } = {},
): string {
  const name = bin.trim() === '' ? 'docker' : bin.trim()
  if (hint.timedOut === true) {
    return `The Docker CLI (${name}) did not answer within 15 seconds. The daemon may be wedged, or docker context may point at an unreachable remote. Check with "docker context ls".`
  }
  if (isLocalCliMissing(raw) || /command not found|exit code 127/i.test(raw)) {
    const alternative = hint.alternativeCli === undefined
      ? ''
      : ` This machine has ${hint.alternativeCli}: put ${hint.alternativeCli} in "Docker CLI" and it works.`
    return `The Docker CLI (${name}) was not found. Install Docker, or point "Docker CLI" at the right path.${alternative}`
  }
  if (/permission denied.*docker\.sock|Got permission denied while trying to connect/i.test(raw)) {
    return `The account cannot use the Docker socket. Add it to the docker group (Linux) or allow Docker Desktop access, then reconnect.`
  }
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|daemon is not running/i.test(raw)) {
    return `The Docker daemon is not running. On Linux: systemctl start docker. On macOS or Windows: start Docker Desktop.`
  }
  return raw === '' ? `The Docker CLI (${name}) could not reach the daemon.` : raw
}

export { findTarget }
