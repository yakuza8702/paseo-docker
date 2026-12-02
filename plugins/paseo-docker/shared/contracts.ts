/** RPC and subscription contracts for the Docker plugin. */

import { defineRpc, defineSubscription } from '@getpaseo/plugin'
import { z } from 'zod'

const targetName = z.string().trim().min(1).max(64)
const ref = z.string().trim().min(1).max(255)

export const configRpc = defineRpc({
  name: 'docker.config',
  input: z.object({}),
  output: z.object({
    targets: z.array(z.any()),
    hostKeys: z.array(z.any()),
    toolsRegistered: z.array(z.string()),
    storagePath: z.string(),
    sshBookAvailable: z.boolean(),
    /** `dind` is the preauthorized dedicated-engine profile. */
    profile: z.enum(['default', 'dind']),
    /** True when only the local engine may be listed, saved or used. */
    localOnly: z.boolean(),
    grants: z.object({
      allowMutations: z.any(),
      allowExec: z.any(),
    }),
  }),
})

export const grantRpc = defineRpc({
  name: 'docker.grants',
  input: z.object({
    capability: z.enum(['allowMutations', 'allowExec']),
    action: z.enum(['status', 'begin', 'revoke']),
    target: targetName.optional(),
  }),
  output: z.any(),
})

export const targetsSaveRpc = defineRpc({
  name: 'docker.targets.save',
  input: z.object({
    target: z.object({
      name: targetName,
      kind: z.enum(['local', 'ssh']),
      book: z.string().default(''),
      host: z.string().default(''),
      port: z.number().int().min(1).max(65535).default(22),
      username: z.string().default(''),
      auth: z.enum(['agent', 'key', 'password']).default('agent'),
      keyPath: z.string().default(''),
      /** New value; an empty string means "keep the saved secret". */
      password: z.string().optional(),
      passphrase: z.string().optional(),
      agentForward: z.boolean().default(false),
      /** Clear the saved secret explicitly. */
      clearPassword: z.boolean().optional(),
      clearPassphrase: z.boolean().optional(),
    }),
  }),
  output: z.object({ target: z.any() }),
})

export const targetsDeleteRpc = defineRpc({
  name: 'docker.targets.delete',
  input: z.object({ name: targetName }),
  output: z.object({ ok: z.boolean() }),
})

export const connectLocalRpc = defineRpc({
  name: 'docker.targets.connect_local',
  input: z.object({}),
  output: z.object({
    name: z.string(),
    kind: z.literal('local'),
    created: z.boolean(),
    saved: z.boolean(),
    reachable: z.boolean(),
    serverVersion: z.string().nullable(),
    message: z.string(),
  }),
})

export const hostKeysRemoveRpc = defineRpc({
  name: 'docker.hostkeys.remove',
  input: z.object({ host: z.string(), port: z.number().int().min(1).max(65535).default(22) }),
  output: z.object({ ok: z.boolean() }),
})

const target = z.string().trim().optional()

export const probeRpc = defineRpc({
  name: 'docker.probe',
  input: z.object({ target }),
  output: z.any(),
})

export const containersRpc = defineRpc({
  name: 'docker.containers',
  input: z.object({ target, all: z.boolean().optional() }),
  output: z.any(),
})

export const attentionRpc = defineRpc({
  name: 'docker.attention',
  input: z.object({ target, limit: z.number().int().min(1).max(500).optional() }),
  output: z.any(),
})

export const inspectRpc = defineRpc({
  name: 'docker.inspect',
  input: z.object({ target, id: ref }),
  output: z.any(),
})

export const statsRpc = defineRpc({
  name: 'docker.stats',
  input: z.object({ target, ids: z.array(ref).optional() }),
  output: z.any(),
})

export const logsRpc = defineRpc({
  name: 'docker.logs',
  input: z.object({
    target,
    id: ref,
    tail: z.number().int().min(1).max(5000).optional(),
    timestamps: z.boolean().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
  }),
  output: z.any(),
})

export const logsGrepRpc = defineRpc({
  name: 'docker.logs.grep',
  input: z.object({
    target,
    id: ref,
    pattern: z.string().min(1).max(512),
    regexp: z.boolean().optional(),
    ignoreCase: z.boolean().optional(),
    since: z.string().optional(),
    until: z.string().optional(),
    context: z.number().int().min(0).max(20).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    tail: z.number().int().min(1).max(5000).optional(),
    timestamps: z.boolean().optional(),
  }),
  output: z.any(),
})

export const imagesRpc = defineRpc({
  name: 'docker.images',
  input: z.object({ target }),
  output: z.any(),
})

export const imageInspectRpc = defineRpc({
  name: 'docker.image.inspect',
  input: z.object({ target, ref }),
  output: z.any(),
})

export const imageRemoveRpc = defineRpc({
  name: 'docker.image.remove',
  input: z.object({ target, ref }),
  output: z.any(),
})

export const imagePruneRpc = defineRpc({
  name: 'docker.image.prune',
  input: z.object({ target }),
  output: z.any(),
})

export const pullSnapshotRpc = defineRpc({
  name: 'docker.image.pull',
  input: z.object({ target, ref, timeoutSec: z.number().int().min(10).max(1800).optional() }),
  output: z.any(),
})

export const networksRpc = defineRpc({
  name: 'docker.networks',
  input: z.object({ target }),
  output: z.any(),
})

export const networkInspectRpc = defineRpc({
  name: 'docker.network.inspect',
  input: z.object({ target, name: ref }),
  output: z.any(),
})

export const networkRemoveRpc = defineRpc({
  name: 'docker.network.remove',
  input: z.object({ target, name: ref }),
  output: z.any(),
})

export const networkPruneRpc = defineRpc({
  name: 'docker.network.prune',
  input: z.object({ target }),
  output: z.any(),
})

export const diskRpc = defineRpc({
  name: 'docker.disk',
  input: z.object({ target }),
  output: z.any(),
})

export const volumesRpc = defineRpc({
  name: 'docker.volumes',
  input: z.object({ target }),
  output: z.any(),
})

export const volumeInspectRpc = defineRpc({
  name: 'docker.volume.inspect',
  input: z.object({ target, name: ref }),
  output: z.any(),
})

export const volumeRemoveRpc = defineRpc({
  name: 'docker.volume.remove',
  input: z.object({ target, name: ref }),
  output: z.any(),
})

export const volumePruneRpc = defineRpc({
  name: 'docker.volume.prune',
  input: z.object({ target }),
  output: z.any(),
})

export const actionRpc = defineRpc({
  name: 'docker.action',
  input: z.object({
    target,
    action: z.enum(['start', 'stop', 'restart', 'remove']),
    id: ref,
  }),
  output: z.any(),
})

export const execRpc = defineRpc({
  name: 'docker.exec',
  input: z.object({
    target,
    id: ref,
    command: z.string().min(1).max(8000),
    timeoutSec: z.number().int().min(1).max(120).optional(),
  }),
  output: z.any(),
})

/* ------------------------------------------------------------- streams */

const streamEnd = z.object({
  kind: z.literal('end'),
  reason: z.string(),
  code: z.number().nullable().optional(),
})

const streamError = z.object({ kind: z.literal('error'), message: z.string() })
const streamReady = z.object({ kind: z.literal('ready') })

export const logsWatch = defineSubscription({
  name: 'docker.logs.watch',
  input: z.object({
    target,
    id: ref,
    tail: z.number().int().min(0).max(5000).optional(),
    timestamps: z.boolean().optional(),
    since: z.string().optional(),
  }),
  event: z.discriminatedUnion('kind', [
    streamReady,
    z.object({
      kind: z.literal('line'),
      channel: z.enum(['stdout', 'stderr']),
      text: z.string(),
    }),
    streamEnd,
    streamError,
  ]),
})

export const statsWatch = defineSubscription({
  name: 'docker.stats.watch',
  input: z.object({ target, ids: z.array(ref).optional() }),
  event: z.discriminatedUnion('kind', [
    streamReady,
    z.object({ kind: z.literal('stats'), stats: z.any() }),
    streamEnd,
    streamError,
  ]),
})

export const eventsWatch = defineSubscription({
  name: 'docker.events.watch',
  input: z.object({ target }),
  event: z.discriminatedUnion('kind', [
    streamReady,
    z.object({ kind: z.literal('event'), event: z.any() }),
    streamEnd,
    streamError,
  ]),
})

export const pullWatch = defineSubscription({
  name: 'docker.pull.watch',
  input: z.object({ target, ref }),
  event: z.discriminatedUnion('kind', [
    streamReady,
    z.object({
      kind: z.literal('line'),
      channel: z.enum(['stdout', 'stderr']),
      text: z.string(),
    }),
    streamEnd,
    streamError,
  ]),
})
