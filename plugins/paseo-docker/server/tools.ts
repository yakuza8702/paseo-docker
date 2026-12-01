/**
 * Agent tools. The read-only thirteen are always attached. The mutation five
 * appear only while `allowMutations` is on, and `docker_exec` only while
 * `allowExec` is on, so the capability really does not exist while it is off.
 *
 * Every tool reads the same target store and engine as the screen.
 */

import { defineAgentTool } from '@getpaseo/plugin/server'
import { z } from 'zod'

import type {
  AttentionItem,
  ContainerDetail,
  ContainerEvent,
  ContainerStats,
  ContainerSummary,
  ImageDetail,
  ImageHistoryEntry,
  ImageSummary,
  VolumeSummary,
  NetworkSummary,
} from '../shared/types'
import type { DockerEngine } from './engine'
import { audited } from './audit'
import { assertSince } from './docker'

const targetParam = z.string().optional().describe('Target name from docker_targets. Omit when only one target is configured. `*` means all targets (docker_ps and docker_attention only).')

function ok(text: string, structuredContent?: unknown) {
  return { text, ...(structuredContent === undefined ? {} : { structuredContent }) }
}

function fail(text: string) {
  return { text, isError: true }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function renderPorts(item: ContainerSummary): string {
  if (item.ports.length === 0) return item.networks.includes('host') ? 'host network' : '-'
  return item.ports.map(port => {
    const host = port.hostIp === undefined ? '' : `${port.hostIp}:`
    const hostPort = port.hostPortRange !== undefined ? `${port.hostPortRange[0]}-${port.hostPortRange[1]}` : port.hostPort === undefined ? '' : String(port.hostPort)
    const containerPort = port.containerPortRange !== undefined ? `${port.containerPortRange[0]}-${port.containerPortRange[1]}` : String(port.containerPort)
    return `${hostPort === '' ? '' : `${host}${hostPort}->`}${containerPort}/${port.protocol}`
  }).join(', ')
}

function renderContainers(containers: ContainerSummary[]): string {
  if (containers.length === 0) return 'no containers'
  const rows = containers.map(item => [
    item.name,
    item.state + (item.health === null ? '' : `/${item.health}`),
    item.image,
    renderPorts(item),
    item.composeProject === null ? '-' : `${item.composeProject}/${item.composeService ?? '-'}`,
    item.shortId,
  ].join(' | '))
  return ['name | state | image | ports | compose | id', '--- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

function renderAttention(items: AttentionItem[], truncated: boolean, degraded: boolean): string {
  if (items.length === 0) return degraded ? 'no containers need attention (some details could not be read)' : 'no containers need attention'
  const rows = items.map(item => [
    item.name,
    item.reasons.join(','),
    item.state + (item.health === null ? '' : `/${item.health}`),
    item.exitCode === null ? '-' : String(item.exitCode),
    item.oomKilled ? 'oom' : '-',
    item.restartCount === null ? '-' : String(item.restartCount),
    item.image,
  ].join(' | '))
  const tail = [truncated ? 'truncated at the requested limit' : '', degraded ? 'degraded: some details could not be read' : '']
    .filter(part => part !== '')
    .join('; ')
  return ['name | reasons | state | exit | oom | restarts | image', '--- | --- | --- | --- | --- | --- | ---', ...rows, ...(tail === '' ? [] : [tail])].join('\n')
}

function renderDetails(details: ContainerDetail[]): string {
  if (details.length === 0) return 'container not found'
  return details.map(detail => [
    `container ${detail.name} (${detail.shortId})`,
    `image: ${detail.image}`,
    `state: ${detail.state}${detail.health === null ? '' : ` / ${detail.health}`}`,
    `exit code: ${detail.exitCode === null ? '-' : String(detail.exitCode)}${detail.oomKilled ? ' (OOM killed)' : ''}`,
    `restarts: ${detail.restartCount === null ? '-' : String(detail.restartCount)} (${detail.restartPolicy ?? 'no policy'})`,
    `created: ${detail.created ?? '-'}; started: ${detail.startedAt ?? '-'}; finished: ${detail.finishedAt ?? '-'}`,
    `ports: ${detail.ports.length === 0 ? '-' : detail.ports.map(port => `${port.hostPort ?? ''}->${port.containerPort}/${port.protocol}`).join(', ')}`,
    `mounts: ${detail.mounts.length === 0 ? '-' : detail.mounts.map(mount => `${mount.source}:${mount.destination}${mount.readWrite ? '' : ' (ro)'}`).join(', ')}`,
    `networks: ${detail.networks.length === 0 ? '-' : detail.networks.map(network => `${network.name}${network.ip === null ? '' : ` (${network.ip})`}`).join(', ')}`,
    `entrypoint: ${detail.entrypoint || '-'}`,
    `command: ${detail.command || '-'}`,
    `health log: ${detail.healthLogTail === null ? '-' : detail.healthLogTail}`,
  ].join('\n')).join('\n\n')
}

function renderStats(stats: ContainerStats[]): string {
  if (stats.length === 0) return 'no stats'
  const rows = stats.map(item => [
    item.name,
    item.cpuPercent === null ? '-' : `${item.cpuPercent.toFixed(2)}%`,
    item.memUsage || '-',
    item.memPercent === null ? '-' : `${item.memPercent.toFixed(2)}%`,
    item.netIO || '-',
    item.blockIO || '-',
    item.pids === null ? '-' : String(item.pids),
  ].join(' | '))
  return ['name | cpu | memory | mem% | net | block | pids', '--- | --- | --- | --- | --- | --- | ---', ...rows].join('\n')
}

function renderImages(images: ImageSummary[]): string {
  if (images.length === 0) return 'no images'
  const rows = images.map(item => [item.reference + (item.dangling ? ' (dangling)' : ''), item.sizeText, item.createdSince, item.shortId].join(' | '))
  return ['reference | size | created | id', '--- | --- | --- | ---', ...rows].join('\n')
}

function renderImageDetail(detail: { ref: string; detail: ImageDetail; history: ImageHistoryEntry[]; historyError: string | null }): string {
  const image = detail.detail
  const lines = [
    `image ${detail.ref} (${image.shortId})`,
    `size: ${image.size === null ? '-' : `${Math.round(image.size / 1024 / 1024 * 100) / 100} MB`}${image.virtualSize === null ? '' : ` (virtual ${Math.round(image.virtualSize / 1024 / 1024 * 100) / 100} MB)`}`,
    `created: ${image.created}; platform: ${image.os}/${image.architecture}`,
    `layers: ${image.layerCount}`,
    `entrypoint: ${image.entrypoint || '-'}`,
    `command: ${image.command || '-'}`,
    `exposed ports: ${image.exposedPorts.length === 0 ? '-' : image.exposedPorts.join(', ')}`,
    `digests: ${image.repoDigests.length === 0 ? '-' : image.repoDigests.join(', ')}`,
    `tags: ${image.repoTags.length === 0 ? '-' : image.repoTags.join(', ')}`,
  ]
  if (detail.history.length > 0) {
    lines.push('build history:')
    for (const entry of detail.history) lines.push(`  ${entry.createdSince} ${entry.sizeText} ${entry.createdBy}`)
  }
  if (detail.historyError !== null) lines.push(`build history unavailable: ${detail.historyError}`)
  return lines.join('\n')
}

function renderEvents(events: ContainerEvent[]): string {
  if (events.length === 0) return 'no container events in this window'
  return events.map(event => {
    const time = event.time === null ? '--:--:--' : new Date(event.time * 1000).toLocaleTimeString('en-GB', { hour12: false })
    const exit = event.exitCode === null ? '' : ` (${String(event.exitCode)})`
    return `${time} ${event.action}${exit} ${event.name}${event.composeProject === null ? '' : ` [${event.composeProject}]`}`
  }).join('\n')
}

function renderNetworks(networks: NetworkSummary[]): string {
  if (networks.length === 0) return 'no networks'
  return ['name | driver | scope | internal | id', '--- | --- | --- | --- | ---', ...networks.map(item => [item.name, item.driver, item.scope, item.internal ? 'yes' : '-', item.shortId].join(' | '))].join('\n')
}

function renderVolumes(volumes: VolumeSummary[]): string {
  if (volumes.length === 0) return 'no volumes'
  return ['name | driver | scope | mountpoint', '--- | --- | --- | ---', ...volumes.map(item => [item.name, item.driver, item.scope, item.mountpoint].join(' | '))].join('\n')
}

/** Build the tools this configuration currently exposes. */
export function createDockerTools(engine: DockerEngine) {
  const tools = []

  tools.push(defineAgentTool({
    name: 'docker_targets',
    title: 'List Docker targets',
    description: 'List configured Docker targets (name, kind, label). Pass probe:true to check the Docker CLI and daemon on each target; SSH targets open connections, so that is slower. Other tools take their target from this list.',
    input: z.object({ probe: z.boolean().optional().describe('Probe the Docker version and daemon reachability for each target.') }),
    async execute({ probe }) {
      try {
        const targets = engine.targets().map(target => ({
          name: target.name,
          kind: target.kind,
          label: target.kind === 'local' ? 'local' : (target.book !== undefined && target.book !== '' ? `book:${target.book}` : `${target.username ?? ''}@${target.host ?? ''}`),
        }))
        if (probe === true) {
          const lines: string[] = []
          for (const target of targets) {
            try {
              const result = await engine.probe(target.name)
              lines.push(`${target.name}: ${result.ok ? `ok (Docker ${result.serverVersion ?? 'unknown'})` : `failed: ${result.error ?? 'unknown error'}`}`)
            } catch (error) {
              lines.push(`${target.name}: failed: ${messageOf(error)}`)
            }
          }
          return ok(lines.join('\n'), { targets })
        }
        if (targets.length === 0) return ok('no Docker targets configured. Use docker_connect_local to add this machine, or add a target in Settings → Plugins → Docker.')
        return ok(targets.map(target => `${target.name} | ${target.kind} | ${target.label}`).join('\n'), { targets })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_connect_local',
    title: 'Connect local Docker',
    description: 'Add or reuse a local Docker target on the daemon machine, select it, and probe the daemon read-only. Existing SSH targets are untouched. Requires no capability switch. It never installs Docker, starts a daemon, changes docker context or environment variables.',
    input: z.object({}),
    async execute() {
      try {
        const result = await engine.connectLocal()
        return ok(`${result.created ? 'Created' : 'Reused'} target ${result.name}. ${result.message}`, result)
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_ps',
    title: 'List containers',
    description: 'List containers (name, state, health, image, ports, compose project/service, short ID). Running containers only by default; all:true includes stopped. target:"*" lists every target grouped, and one unreachable target does not affect the others. An empty ports list does not mean nothing is exposed: host-network containers publish on the host, and the net field says so.',
    input: z.object({
      target: targetParam,
      all: z.boolean().optional().describe('Include stopped containers.'),
    }),
    async execute({ target, all }) {
      try {
        if ((target ?? '').trim() === '*') {
          const groups = await engine.containersAcrossTargets(all === true)
          const text = groups.map(group => `## ${group.target} (${group.label})\n${group.ok ? renderContainers(group.data ?? []) : `error: ${group.error ?? 'unknown error'}`}`).join('\n\n')
          return ok(text, { groups })
        }
        const containers = await engine.containers(target, all === true)
        return ok(renderContainers(containers), { containers })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_attention',
    title: 'Containers needing attention',
    description: 'Summarise containers needing attention: unhealthy, repeatedly restarting, OOM-killed, non-zero exit or dead. Each item carries reasons, exitCode, oomKilled and restartCount; OOM and the real exit code come from docker inspect. target:"*" covers every target. Call this first when you do not know which machine or container to inspect.',
    input: z.object({
      target: targetParam,
      limit: z.number().int().min(1).max(500).optional().describe('Maximum items after filtering and severity sorting (default 100).'),
    }),
    async execute({ target, limit }) {
      try {
        if ((target ?? '').trim() === '*') {
          const groups = await engine.attentionAcrossTargets(limit) as { target: string; label: string; ok: boolean; error?: string; data?: { items: AttentionItem[]; total: number; truncated: boolean; degraded: boolean } }[]
          const text = groups.map(group => `## ${group.target} (${group.label})\n${group.ok && group.data !== undefined ? renderAttention(group.data.items, group.data.truncated, group.data.degraded) : `error: ${group.error ?? 'unknown error'}`}`).join('\n\n')
          return ok(text, { groups })
        }
        const result = await engine.attention(target, limit)
        return ok(renderAttention(result.items, result.truncated, result.degraded), result)
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_inspect',
    title: 'Inspect a container',
    description: 'Authoritative docker inspect data for one container: state, health check output, exit code, restart count and policy, ports, mounts, networks and startup command.',
    input: z.object({ target: targetParam, id: z.string().min(1).describe('Container name or ID from docker_ps.') }),
    async execute({ target, id }) {
      try {
        const details = await engine.inspect(target, id)
        return ok(renderDetails(details), { details })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_logs',
    title: 'Read container logs',
    description: 'Read the tail of a container log (docker logs --tail). Defaults to the configured logTailDefault, without timestamps. Use docker_logs_grep when the error is deeper in history or you need a time window.',
    input: z.object({
      target: targetParam,
      id: z.string().min(1).describe('Container name or ID.'),
      tail: z.number().int().min(1).max(5000).optional().describe('Lines from the end (default from settings, 200).'),
      timestamps: z.boolean().optional().describe('Prefix every line with a timestamp.'),
      since: z.string().optional().describe('Start of the window, docker syntax (for example 10m or 2026-09-09T10:00:00).'),
      until: z.string().optional().describe('End of the window, docker syntax.'),
    }),
    async execute({ target, id, tail, timestamps, since, until }) {
      try {
        const result = await engine.logs(target, id, {
          tail: tail ?? engine.settings.logTailDefault,
          ...(timestamps === true ? { timestamps: true } : {}),
          ...(since === undefined ? {} : { since: assertSince(since) }),
          ...(until === undefined ? {} : { until: assertSince(until) }),
        })
        return ok(`${result.text === '' ? '(no log output)' : result.text}${result.truncated ? '\n[output truncated at the configured limit]' : ''}`, result)
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_logs_grep',
    title: 'Search container logs',
    description: 'Search a container log server-side: scans all history (or a since/until window) and returns matching lines with context. Literal substring by default (grep -F, no regex risk); regexp:true treats pattern as a JavaScript regular expression. Reports matched, scanned, limited and truncated honestly, so "only scanned this far" is distinguishable from "scanned everything". Use docker_logs when the error is in the recent tail; use this tool for deep history, keywords, error codes or request IDs.',
    input: z.object({
      target: targetParam,
      id: z.string().min(1).describe('Container name or ID.'),
      pattern: z.string().min(1).max(512).describe('Literal substring, or a regular expression when regexp:true.'),
      regexp: z.boolean().optional().describe('Interpret pattern as a JavaScript regular expression.'),
      ignoreCase: z.boolean().optional().describe('Case-insensitive matching.'),
      since: z.string().optional().describe('Start of the window, docker syntax.'),
      until: z.string().optional().describe('End of the window, docker syntax.'),
      context: z.number().int().min(0).max(20).optional().describe('Context lines before and after each hit (default 2).'),
      limit: z.number().int().min(1).max(500).optional().describe('Maximum returned hits (default 200).'),
      tail: z.number().int().min(1).max(5000).optional().describe('Scan only the last N lines; omitted means all history.'),
      timestamps: z.boolean().optional().describe('Keep timestamps (default on).'),
    }),
    async execute(input) {
      try {
        const result = await engine.logsGrep(input.target, input.id, {
          pattern: input.pattern,
          ...(input.regexp === true ? { regexp: true } : {}),
          ...(input.ignoreCase === true ? { ignoreCase: true } : {}),
          ...(input.since === undefined ? {} : { since: input.since }),
          ...(input.until === undefined ? {} : { until: input.until }),
          ...(input.context === undefined ? {} : { context: input.context }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.tail === undefined ? {} : { tail: input.tail }),
          ...(input.timestamps === false ? { timestamps: false } : {}),
        })
        const lines = result.lines.map(line => `${line.hit ? '>' : ' '} ${line.stream === 'err' ? '[err]' : '[out]'} ${line.text}`).join('\n')
        const notes = [
          `${result.matched} hit(s), scanned ${result.scanned} line(s), returned ${result.returned}`,
          result.limited ? `hits exceed the limit (${result.limited ? 'limited' : ''})` : '',
          result.truncated ? 'the scan output exceeded the byte limit; the oldest part of the window was not searched' : '',
        ].filter(part => part !== '').join('; ')
        return ok(`${notes}\n${lines === '' ? '(no matches)' : lines}`, result)
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_stats',
    title: 'Container resource snapshot',
    description: 'One docker stats --no-stream snapshot: CPU percent, memory usage and share, network IO, block IO and PIDs. Omit ids for all running containers. Live following is a panel capability; this tool keeps single-value snapshot semantics.',
    input: z.object({ target: targetParam, ids: z.array(z.string()).optional().describe('Container names or IDs to measure; omitted means all running containers.') }),
    async execute({ target, ids }) {
      try {
        const stats = await engine.stats(target, ids ?? [])
        return ok(renderStats(stats), { stats })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_events',
    title: 'Container event snapshot',
    description: 'A container-event snapshot for the last window: start, die, stop, kill, oom, health_status, destroy, rename and update. Noise such as exec_* is already dropped. For continuous observation use the Activity strip in the panel.',
    input: z.object({ target: targetParam, since: z.string().optional().describe('Start of the window, docker syntax (default 10m).') }),
    async execute({ target, since }) {
      try {
        const events = await engine.events(target, assertSince(since ?? '10m'))
        return ok(renderEvents(events), { events })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_images',
    title: 'List images',
    description: 'List images (repository:tag, size, created, short ID). Dangling images carry a marker.',
    input: z.object({ target: targetParam }),
    async execute({ target }) {
      try {
        const images = await engine.images(target)
        return ok(renderImages(images), { images })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_image_inspect',
    title: 'Inspect an image',
    description: 'Authoritative image details plus build history: size, virtual size, created, platform, layer count and layers, entrypoint, command, exposed ports, digest and per-layer build commands.',
    input: z.object({ target: targetParam, ref: z.string().min(1).describe('Image reference (repository:tag, digest or ID).') }),
    async execute({ target, ref }) {
      try {
        const detail = await engine.imageInspect(target, ref)
        return ok(renderImageDetail(detail), detail)
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_networks',
    title: 'List networks',
    description: 'List Docker networks (name, driver, scope, internal flag, short ID). Connected containers are fetched only in the details view.',
    input: z.object({ target: targetParam }),
    async execute({ target }) {
      try {
        const networks = await engine.networks(target)
        return ok(renderNetworks(networks), { networks })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  tools.push(defineAgentTool({
    name: 'docker_volumes',
    title: 'List volumes',
    description: 'List Docker volumes (name, driver, scope, mountpoint).',
    input: z.object({ target: targetParam }),
    async execute({ target }) {
      try {
        const volumes = await engine.volumes(target)
        return ok(renderVolumes(volumes), { volumes })
      } catch (error) {
        return fail(messageOf(error))
      }
    },
  }))

  if (engine.settings.allowMutations) {
    tools.push(defineAgentTool({
      name: 'docker_action',
      title: 'Change a container state',
      description: 'Start, stop, restart or remove a container. remove is destructive: it deletes the container configuration and writable layer (not data volumes). Confirm the target container with the user before removing. Remove runs docker rm without -f, so a running container must be stopped first.',
      input: z.object({
        target: targetParam,
        action: z.enum(['start', 'stop', 'restart', 'remove']).describe('Lifecycle action.'),
        id: z.string().min(1).describe('Container name or ID.'),
      }),
      async execute({ target, action, id }) {
        if (!engine.settings.allowMutations) return fail('Docker mutations are disabled; turn on "Allow mutations" in Settings → Plugins → Docker.')
        try {
          const result = await audited(
            { capability: 'allowMutations', source: 'tool', action: `container.${action}`, target: engine.pickTarget(target).name, ref: id },
            () => engine.action(target, action, id),
          )
          return ok(`${action} ${id}: ${result.message}`, result)
        } catch (error) {
          return fail(messageOf(error))
        }
      },
    }))

    tools.push(defineAgentTool({
      name: 'docker_image_remove',
      title: 'Remove an image',
      description: 'Remove an image with docker image rm (without -f). Destructive: it fails when the image is referenced by a container or child image. Confirm the image and restate the consequences before running.',
      input: z.object({ target: targetParam, ref: z.string().min(1).describe('Image reference.') }),
      async execute({ target, ref }) {
        if (!engine.settings.allowMutations) return fail('Docker mutations are disabled; turn on "Allow mutations" in Settings → Plugins → Docker.')
        try {
          const result = await audited(
            { capability: 'allowMutations', source: 'tool', action: 'image.remove', target: engine.pickTarget(target).name, ref },
            () => engine.imageRemove(target, ref),
          )
          return ok(`removed ${ref}: ${result.message}`, result)
        } catch (error) {
          return fail(messageOf(error))
        }
      },
    }))

    tools.push(defineAgentTool({
      name: 'docker_image_prune',
      title: 'Prune dangling images',
      description: 'Remove dangling (untagged) images with docker image prune -f. Deliberately without --all, so tagged images are never removed.',
      input: z.object({ target: targetParam }),
      async execute({ target }) {
        if (!engine.settings.allowMutations) return fail('Docker mutations are disabled; turn on "Allow mutations" in Settings → Plugins → Docker.')
        try {
          const result = await audited(
            { capability: 'allowMutations', source: 'tool', action: 'image.prune', target: engine.pickTarget(target).name },
            () => engine.imagePrune(target),
          )
          return ok(result.message, result)
        } catch (error) {
          return fail(messageOf(error))
        }
      },
    }))

    tools.push(defineAgentTool({
      name: 'docker_image_pull',
      title: 'Pull an image',
      description: 'Pull an image in snapshot form. It may take several minutes. For per-layer progress use the images page pull stream in the panel.',
      input: z.object({
        target: targetParam,
        ref: z.string().min(1).describe('Image reference.'),
        timeoutSec: z.number().int().min(10).max(1800).optional().describe('Timeout in seconds (default 600).'),
      }),
      async execute({ target, ref, timeoutSec }) {
        if (!engine.settings.allowMutations) return fail('Docker mutations are disabled; turn on "Allow mutations" in Settings → Plugins → Docker.')
        try {
          const result = await audited(
            { capability: 'allowMutations', source: 'tool', action: 'image.pull', target: engine.pickTarget(target).name, ref },
            () => engine.pullSnapshot(target, ref, timeoutSec),
            row => row.code === null ? undefined : `code=${String(row.code)}`,
          )
          return ok(`${result.text}\n[exit code: ${result.code === null ? 'null' : String(result.code)}]${result.truncated ? ' [truncated]' : ''}`, result)
        } catch (error) {
          return fail(messageOf(error))
        }
      },
    }))
  }

  if (engine.settings.allowExec) {
    tools.push(defineAgentTool({
      name: 'docker_exec',
      title: 'Run a command in a container',
      description: 'Run a one-shot command inside a container (docker exec <id> sh -c <command>) and return the exit code, stdout and stderr. There is no TTY, so interactive tools do not work. For an interactive shell use the Terminal button in the panel, or run docker exec -it in a Paseo terminal.',
      input: z.object({
        target: targetParam,
        id: z.string().min(1).describe('Container name or ID.'),
        command: z.string().min(1).max(8000).describe('Command run through sh -c inside the container.'),
        timeoutSec: z.number().int().min(1).max(120).optional().describe('Timeout in seconds (default from settings, 30).'),
      }),
      async execute({ target, id, command, timeoutSec }) {
        if (!engine.settings.allowExec) return fail('Docker exec is disabled; turn on "Allow exec" in Settings → Plugins → Docker.')
        try {
          const result = await audited(
            { capability: 'allowExec', source: 'tool', action: 'exec', target: engine.pickTarget(target).name, ref: id },
            () => engine.exec(target, id, command, timeoutSec),
            row => `code=${String(row.code)} cmd=${row.command}`,
          )
          const output = [result.stdout, result.stderr].filter(part => part !== '').join('\n')
          return ok(`[exit code: ${result.code === null ? 'null' : String(result.code)}]\n${output || '(no output)'}`, result)
        } catch (error) {
          return fail(messageOf(error))
        }
      },
    }))
  }

  return tools
}
