/**
 * Docker — Paseo plugin (daemon half).
 *
 * Port of `@hyzyn/dsh-docker` 0.13.2:
 *
 *   DSH `/api/dsh-docker/*` routes        -> `server.handle(<defineRpc>)`
 *   DSH SSE streams                       -> `defineSubscription`
 *   DSH `ctx.tools.register`              -> `defineAgentTool` + `agent.open.before`
 *   DSH `systemPrompt.section`            -> `agent.open.before` appendSystemPrompt
 *   DSH settings card (namespace `docker`) -> `defineSettings` + the Docker settings screen
 *   DSH capability switches               -> two settings switches plus out-of-band grants
 *   DSH connection-book reuse (tty)       -> read-only reuse of paseo-ssh's host store
 *   DSH host fingerprint TOFU              -> kept, stored beside the targets
 *
 * The Docker socket is close to root on the target host, so the plugin remains
 * read-only by default. A capability switch expresses intent; the capability is
 * effective only when the daemon also sees a launch environment grant or a
 * persistent file grant written after the operator ran a one-time host command.
 */

import type { PluginServerContext } from '@getpaseo/plugin/server'

import {
  actionRpc,
  attentionRpc,
  configRpc,
  connectLocalRpc,
  containersRpc,
  diskRpc,
  eventsWatch,
  execRpc,
  grantRpc,
  hostKeysRemoveRpc,
  imageInspectRpc,
  imagePruneRpc,
  imageRemoveRpc,
  imagesRpc,
  inspectRpc,
  logsGrepRpc,
  logsRpc,
  logsWatch,
  networkInspectRpc,
  networkPruneRpc,
  networkRemoveRpc,
  networksRpc,
  probeRpc,
  pullSnapshotRpc,
  pullWatch,
  statsRpc,
  statsWatch,
  targetsDeleteRpc,
  targetsSaveRpc,
  volumeInspectRpc,
  volumePruneRpc,
  volumeRemoveRpc,
  volumesRpc,
} from './shared/contracts'
import { EMPTY_DOCKER_VALUES, dockerSettings, type DockerSettingsValues } from './shared/settings'
import type { HostKeyRecord, TargetSummary } from './shared/types'
import { DockerEngine } from './server/engine'
import { auditCapabilityUse, audited } from './server/audit'
import { parseContainerEvent, parseStatsJson } from './server/docker'
import {
  beginGrant,
  capabilityGranted,
  checkGrant,
  grantState,
  logLoadedGrants,
  revokeGrant,
} from './server/grants'
import { effectiveCapabilities, toolsFor } from './server/capabilities'
import { dindProfile, localOnly } from './server/scope'
import {
  hostKeyStore,
  listHostKeys,
  summarizeTarget,
  storePath,
} from './server/store'
import { createDockerTools } from './server/tools'

const DOCKER_GUIDANCE = [
  'The Paseo Docker plugin is installed on this host: the Docker sidebar item opens containers, images, compose projects, networks and volumes for the local machine and for SSH targets.',
  'Read-only by default. Container start/stop/restart/remove, image remove/prune/pull, network and volume remove/prune need the user to turn on "Allow mutations"; the one-shot docker_exec tool needs "Allow exec". Those switches also need an out-of-band host grant, so the related tools are not attached without it.',
  'Tools: docker_targets lists targets (probe:true checks the daemon); docker_connect_local adds this machine as a local target; docker_ps lists containers (target:"*" groups every target); docker_attention ranks unhealthy, restarting, OOM-killed, non-zero-exit and dead containers; docker_inspect reads authoritative details; docker_logs reads the tail; docker_logs_grep searches all history server-side; docker_stats reads a snapshot; docker_events reads an event window; docker_images, docker_image_inspect, docker_networks and docker_volumes list the rest. docker_action, docker_image_remove, docker_image_prune, docker_image_pull and docker_exec appear only with their switch and grant in place.',
  'Troubleshooting order: docker_attention (target:"*" when unsure which machine) -> docker_ps -> docker_logs (the tail is usually enough) -> docker_logs_grep (pattern/since/until for deep history) -> docker_inspect -> docker_stats -> docker_events; for images docker_images -> docker_image_inspect.',
  'Confirm the target container and restate the consequences before a destructive action. The Docker socket is equivalent to root on the target engine, so never perform a mutation the user did not ask for. Network and volume removal/pruning are panel-only and have no agent tools.',
  ...(dindProfile()
    ? ['This daemon runs the DinD profile: only the dedicated local engine is exposed; SSH targets are hidden and refused, and the mutation/exec grants are scoped to that engine. The Docker CLI is pinned to /usr/bin/docker with an explicit deployment endpoint; DOCKER_CONTEXT and user Docker config are not used.']
    : []),
].join(' ')

function valuesOf(state: unknown): DockerSettingsValues {
  const candidate = state as { status?: string; values?: Partial<DockerSettingsValues> } | null
  if (candidate?.status === 'ready' && candidate.values) {
    return {
      ...EMPTY_DOCKER_VALUES,
      ...candidate.values,
    }
  }
  return EMPTY_DOCKER_VALUES
}

/** Split a text stream into complete lines, carrying the partial tail across chunks. */
function lineSplitter(onLine: (line: string) => void, splitCarriageReturn = false): { push(text: string): void; flush(): void } {
  let pending = ''
  const separator = (text: string): number => {
    const newline = text.indexOf('\n')
    const carriage = splitCarriageReturn ? text.indexOf('\r') : -1
    if (newline === -1) return carriage
    if (carriage === -1) return newline
    return Math.min(newline, carriage)
  }
  return {
    push(text: string) {
      pending += text
      let index = separator(pending)
      while (index !== -1) {
        const line = pending.slice(0, index).replace(/\r$/, '')
        pending = pending.slice(index + 1)
        onLine(line)
        index = separator(pending)
      }
    },
    flush() {
      if (pending !== '') {
        onLine(pending.replace(/\r$/, ''))
        pending = ''
      }
    },
  }
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(dockerSettings)
  let values = valuesOf(undefined)
  const engine = new DockerEngine({ ...values, allowMutations: false, allowExec: false })
  const activeStreams = new Set<AbortController>()

  if (dindProfile()) {
    try {
      const ensured = engine.ensureLocalTarget()
      console.log(`[paseo-docker] DinD profile local target ${ensured.name}${ensured.created ? ' created' : ' ready'}`)
    } catch (error) {
      console.warn(`[paseo-docker] could not ensure the DinD local target: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** The switches are intent; a grant makes them effective. */
  const effective = (): DockerSettingsValues => ({
    ...values,
    ...effectiveCapabilities(values, {
      allowMutations: capabilityGranted('allowMutations'),
      allowExec: capabilityGranted('allowExec'),
    }),
  })

  const apply = (state: unknown): void => {
    values = valuesOf(state)
    engine.setSettings(effective())
    if (!values.enabled) {
      for (const controller of [...activeStreams]) controller.abort()
      activeStreams.clear()
    }
  }
  void settingsHandle.read().then(apply).catch(() => undefined)
  const stopSettings = settingsHandle.subscribe(apply)
  logLoadedGrants()

  const requireEnabled = (): void => {
    if (!values.enabled) {
      throw new Error('The Docker plugin is disabled. Turn on "Plugin enabled" in Settings → Plugins → Docker.')
    }
  }

  const requireMutations = (): void => {
    if (!values.allowMutations) {
      throw new Error('Docker mutations are disabled. Turn on "Allow mutations" in Settings → Plugins → Docker, then retry.')
    }
    if (!capabilityGranted('allowMutations')) {
      throw new Error('Docker mutations have no host grant. Open Settings → Plugins → Docker and run the grant command, or set PASEO_DOCKER_ALLOW_MUTATIONS=1 in the daemon environment.')
    }
  }

  const requireExec = (): void => {
    if (!values.allowExec) {
      throw new Error('Docker exec is disabled. Turn on "Allow exec" in Settings → Plugins → Docker, then retry.')
    }
    if (!capabilityGranted('allowExec')) {
      throw new Error('Docker exec has no host grant. Open Settings → Plugins → Docker and run the grant command, or set PASEO_DOCKER_ALLOW_EXEC=1 in the daemon environment.')
    }
  }

  /** Register an RPC behind the master switch (config is the way back in). */
  const handle = (contract: { name: string }, handler: (input: any, context: any) => any): void => {
    const always = new Set([
      'docker.config',
      'docker.targets.save',
      'docker.targets.delete',
      'docker.hostkeys.remove',
      'docker.grants',
    ])
    server.handle(contract as any, ((input: any, context: any) => {
      if (!always.has(contract.name)) requireEnabled()
      return handler(input, context)
    }) as any)
  }

  /** Link a Paseo subscription signal to a plugin-owned controller. */
  const linkedSignal = (signal: AbortSignal): { signal: AbortSignal; release(): void } => {
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', abort, { once: true })
    activeStreams.add(controller)
    return {
      signal: controller.signal,
      release() {
        activeStreams.delete(controller)
        signal.removeEventListener('abort', abort)
      },
    }
  }

  /* ------------------------------------------------------------- agent */

  server.addHook('agent.open.before', async ({ request }) => {
    if (!values.enabled) return request
    const attached = createDockerTools(engine)
    const append = values.announceToAgent
      ? [...(request.appendSystemPrompt ?? []), DOCKER_GUIDANCE]
      : request.appendSystemPrompt
    return {
      ...request,
      tools: [...request.tools, ...attached],
      ...(append === undefined ? {} : { appendSystemPrompt: append }),
    }
  })

  /* --------------------------------------------------------- config/targets */

  server.handle(configRpc, async () => ({
    targets: engine.targets().map(summarizeTarget) as TargetSummary[],
    hostKeys: (localOnly() ? [] : listHostKeys()) as HostKeyRecord[],
    toolsRegistered: values.enabled ? toolsFor(effective()) : [],
    storagePath: storePath(),
    sshBookAvailable: localOnly() ? false : engine.books().size > 0,
    profile: (dindProfile() ? 'dind' : 'default') as 'default' | 'dind',
    localOnly: localOnly(),
    grants: {
      allowMutations: grantState('allowMutations'),
      allowExec: grantState('allowExec'),
    },
  }))

  handle(targetsSaveRpc, async ({ target }) => {
    const saved = engine.saveTarget({
      name: target.name,
      kind: target.kind,
      book: target.book,
      host: target.host,
      port: target.port,
      username: target.username,
      auth: target.auth,
      keyPath: target.keyPath,
      agentForward: target.agentForward,
      password: target.password,
      passphrase: target.passphrase,
      clearPassword: target.clearPassword,
      clearPassphrase: target.clearPassphrase,
    })
    return { target: summarizeTarget(saved) }
  })

  handle(targetsDeleteRpc, async ({ name }) => ({ ok: engine.deleteTarget(name) }))

  handle(connectLocalRpc, async () => await engine.connectLocal())

  handle(hostKeysRemoveRpc, async ({ host, port }) => ({ ok: hostKeyStore().remove(host, port) }))

  handle(grantRpc, async ({ capability, action }) => {
    const state = action === 'begin'
      ? beginGrant(capability)
      : action === 'revoke'
        ? revokeGrant(capability)
        : checkGrant(capability)
    // A grant completing or being revoked changes effective capability at once,
    // including for tool definitions already attached to an open agent.
    engine.setSettings(effective())
    return state
  })

  /* -------------------------------------------------------------- read RPCs */

  handle(probeRpc, async ({ target }) => await engine.probe(target))

  handle(containersRpc, async ({ target, all }) => {
    if ((target ?? '').trim() === '*') return { groups: await engine.containersAcrossTargets(all === true) }
    return { containers: await engine.containers(target, all === true) }
  })

  handle(attentionRpc, async ({ target, limit }) => {
    if ((target ?? '').trim() === '*') return { groups: await engine.attentionAcrossTargets(limit) }
    return await engine.attention(target, limit)
  })

  handle(inspectRpc, async ({ target, id }) => ({ details: await engine.inspect(target, id) }))

  handle(statsRpc, async ({ target, ids }) => ({ stats: await engine.stats(target, ids ?? []) }))

  handle(logsRpc, async ({ target, id, tail, timestamps, since, until }) => ({
    logs: await engine.logs(target, id, {
      tail: tail ?? values.logTailDefault,
      ...(timestamps === true ? { timestamps: true } : {}),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
    }),
  }))

  handle(logsGrepRpc, async input => await engine.logsGrep(input.target, input.id, input))

  handle(imagesRpc, async ({ target }) => ({ images: await engine.images(target) }))

  handle(imageInspectRpc, async ({ target, ref }) => ({ image: await engine.imageInspect(target, ref) }))

  handle(networksRpc, async ({ target }) => ({ networks: await engine.networks(target) }))

  handle(networkInspectRpc, async ({ target, name }) => ({ network: await engine.networkInspect(target, name) }))

  handle(volumesRpc, async ({ target }) => ({ volumes: await engine.volumes(target) }))

  handle(diskRpc, async ({ target }) => ({ rows: await engine.disk(target) }))

  handle(volumeInspectRpc, async ({ target, name }) => ({ volume: await engine.volumeInspect(target, name) }))

  /* ------------------------------------------------------------ mutate RPCs */

  handle(actionRpc, async ({ target, action, id }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: `container.${action}` as any, target: picked.name, ref: id },
        () => engine.action(target, action, id),
      ),
    }
  })

  handle(imageRemoveRpc, async ({ target, ref }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'image.remove', target: picked.name, ref },
        () => engine.imageRemove(target, ref),
      ),
    }
  })

  handle(imagePruneRpc, async ({ target }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'image.prune', target: picked.name },
        () => engine.imagePrune(target),
      ),
    }
  })

  handle(pullSnapshotRpc, async ({ target, ref, timeoutSec }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'image.pull', target: picked.name, ref },
        () => engine.pullSnapshot(target, ref, timeoutSec),
      ),
    }
  })

  handle(networkRemoveRpc, async ({ target, name }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'network.remove', target: picked.name, ref: name },
        () => engine.networkRemove(target, name),
      ),
    }
  })

  handle(networkPruneRpc, async ({ target }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'network.prune', target: picked.name },
        () => engine.networkPrune(target),
      ),
    }
  })

  handle(volumeRemoveRpc, async ({ target, name }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'volume.remove', target: picked.name, ref: name },
        () => engine.volumeRemove(target, name),
      ),
    }
  })

  handle(volumePruneRpc, async ({ target }) => {
    requireMutations()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowMutations', source: 'rpc', action: 'volume.prune', target: picked.name },
        () => engine.volumePrune(target),
      ),
    }
  })

  handle(execRpc, async ({ target, id, command, timeoutSec }) => {
    requireExec()
    const picked = engine.pickTarget(target)
    return {
      result: await audited(
        { capability: 'allowExec', source: 'rpc', action: 'exec', target: picked.name, ref: id },
        () => engine.exec(target, id, command, timeoutSec),
        row => `code=${String(row.code)} cmd=${row.command}`,
      ),
    }
  })

  /* ------------------------------------------------------------- streams */

  server.handle(eventsWatch, ({ target }, { push, signal }) => {
    requireEnabled()
    let closed = false
    let chain = Promise.resolve()
    const send = (event: any): void => {
      if (closed) return
      chain = chain.then(() => push(event)).catch(() => undefined)
    }
    const link = linkedSignal(signal)
    const lines = lineSplitter(line => {
      if (line.trim() === '') return
      const event = parseContainerEvent(line)
      if (event !== null) send({ kind: 'event', event })
    })
    const resolved = engine.apiFor(target, link.signal)
    queues(send, resolved.api.eventsStream({
      onStdout(chunk: string) { lines.push(chunk) },
      onStderr(chunk: string) {
        const text = chunk.trim()
        if (text !== '') send({ kind: 'error', message: text })
      },
      onStart() { send({ kind: 'ready' }) },
    }, link.signal), (code: number | null) => {
      lines.flush()
      send({ kind: 'end', reason: 'events-exit', code })
      link.release()
    }, send, () => link.release())
    link.signal.addEventListener('abort', () => { closed = true; link.release() }, { once: true })
  })

  server.handle(logsWatch, ({ target, id, tail, timestamps, since }, { push, signal }) => {
    requireEnabled()
    let closed = false
    let chain = Promise.resolve()
    const send = (event: any): void => {
      if (closed) return
      chain = chain.then(() => push(event)).catch(() => undefined)
    }
    const stdout = lineSplitter(line => send({ kind: 'line', channel: 'stdout', text: line }))
    const stderr = lineSplitter(line => send({ kind: 'line', channel: 'stderr', text: line }))
    const link = linkedSignal(signal)
    const resolved = engine.apiFor(target, link.signal)
    queues(send, resolved.api.logsStream(id, {
      tail: tail ?? values.logTailDefault,
      ...(timestamps === true ? { timestamps: true } : {}),
      ...(since === undefined ? {} : { since }),
    }, {
      onStdout(chunk: string) { stdout.push(chunk) },
      onStderr(chunk: string) { stderr.push(chunk) },
      onStart() { send({ kind: 'ready' }) },
    }, link.signal), (code: number | null) => {
      stdout.flush()
      stderr.flush()
      send({ kind: 'end', reason: 'container-exit', code })
      link.release()
    }, send, () => link.release())
    link.signal.addEventListener('abort', () => { closed = true; link.release() }, { once: true })
  })

  server.handle(statsWatch, ({ target, ids }, { push, signal }) => {
    requireEnabled()
    let closed = false
    let chain = Promise.resolve()
    const send = (event: any): void => {
      if (closed) return
      chain = chain.then(() => push(event)).catch(() => undefined)
    }
    const lines = lineSplitter(line => {
      if (line.trim() === '') return
      try {
        const stats = parseStatsJson(line)
        if (stats.length > 0) send({ kind: 'stats', stats: stats[0] })
      } catch {
        // A partial or renderer frame is not a failure; the next frame carries the sample.
      }
    })
    const link = linkedSignal(signal)
    const resolved = engine.apiFor(target, link.signal)
    queues(send, resolved.api.statsStream(ids ?? [], {
      onStdout(chunk: string) { lines.push(chunk) },
      onStderr(chunk: string) {
        const text = chunk.trim()
        if (text !== '') send({ kind: 'error', message: text })
      },
      onStart() { send({ kind: 'ready' }) },
    }, link.signal), (code: number | null) => {
      lines.flush()
      send({ kind: 'end', reason: 'stats-exit', code })
      link.release()
    }, send, () => link.release())
    link.signal.addEventListener('abort', () => { closed = true; link.release() }, { once: true })
  })

  server.handle(pullWatch, ({ target, ref }, { push, signal }) => {
    requireEnabled()
    requireMutations()
    let closed = false
    let chain = Promise.resolve()
    const send = (event: any): void => {
      if (closed) return
      chain = chain.then(() => push(event)).catch(() => undefined)
    }
    const picked = engine.pickTarget(target)
    const fields = { capability: 'allowMutations' as const, source: 'rpc' as const, action: 'image.pull' as const, target: picked.name, ref }
    auditCapabilityUse({ ...fields, event: 'start' })
    const stdout = lineSplitter(line => send({ kind: 'line', channel: 'stdout', text: line }), true)
    const stderr = lineSplitter(line => send({ kind: 'line', channel: 'stderr', text: line }), true)
    const link = linkedSignal(signal)
    const resolved = engine.apiFor(target, link.signal)
    queues(send, resolved.api.pullStream(ref, {
      onStdout(chunk: string) { stdout.push(chunk) },
      onStderr(chunk: string) { stderr.push(chunk) },
      onStart() { send({ kind: 'ready' }) },
    }, link.signal), (code: number | null) => {
      stdout.flush()
      stderr.flush()
      send({ kind: 'end', reason: 'pull-exit', code })
      auditCapabilityUse({ ...fields, event: 'end', ok: code === 0, reason: 'pull-exit', code })
      link.release()
    }, send, () => link.release())
    link.signal.addEventListener('abort', () => { closed = true; link.release() }, { once: true })
  })

  return () => {
    stopSettings()
    for (const controller of [...activeStreams]) controller.abort()
    activeStreams.clear()
    engine.dispose()
  }
}

/**
 * Chain one stream's terminal callback after its events, then report a thrown
 * stream as an `error` event. Keeping a single promise chain per subscriber
 * preserves the order Paseo's push model expects.
 */
function queues(
  send: (event: unknown) => void,
  stream: Promise<{ code: number | null }>,
  onEnd: (code: number | null) => void,
  _send: (event: unknown) => void,
  onError?: () => void,
): void {
  stream.then(result => onEnd(result.code)).catch((error: unknown) => {
    send({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    onError?.()
  })
}
