/**
 * Wire contracts shared by the SSH screen and the daemon subprocess.
 *
 * Every call is a Paseo RPC. Binary values are top-level `Uint8Array` only:
 * the plugin transport sends those as raw bytes and everything else as JSON.
 * A chunk frame therefore carries its transfer id and offset in a small binary
 * header (see `shared/chunks.ts`), not in a nested object.
 */

import { defineRpc, defineSubscription } from '@getpaseo/plugin'
import { z } from 'zod'

/* ------------------------------------------------------------------ shapes */

export const sshAuthSchema = z.object({
  kind: z.enum(['key', 'password', 'agent']),
  keyPath: z.string().optional(),
  passphrase: z.string().optional(),
  password: z.string().optional(),
  agentPath: z.string().optional(),
})

export const hostSummarySchema = z.object({
  alias: z.string(),
  host: z.string(),
  port: z.number().int(),
  user: z.string(),
  auth: z.enum(['key', 'password', 'agent']),
  keyReady: z.boolean(),
  proxyJump: z.array(z.string()),
  proxyCommand: z.string().optional(),
  description: z.string().optional(),
  environment: z.string().optional(),
  tags: z.array(z.string()),
  location: z.string().optional(),
  forwardAgent: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export const panelHostSchema = hostSummarySchema.extend({
  keyPath: z.string().optional(),
})

export const hostCreateSchema = z.object({
  alias: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().min(1),
  auth: sshAuthSchema,
  managedKeyId: z.string().optional(),
  proxyJump: z.array(z.string()).optional(),
  proxyCommand: z.string().optional(),
  description: z.string().optional(),
  environment: z.string().optional(),
  tags: z.array(z.string()).optional(),
  location: z.string().optional(),
  forwardAgent: z.boolean().optional(),
})

export const hostPatchSchema = z.object({
  alias: z.string().optional(),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().optional(),
  auth: sshAuthSchema.optional(),
  managedKeyId: z.string().optional(),
  proxyJump: z.array(z.string()).optional(),
  proxyCommand: z.string().optional(),
  description: z.string().optional(),
  environment: z.string().optional(),
  tags: z.array(z.string()).optional(),
  location: z.string().optional(),
  forwardAgent: z.boolean().optional(),
})

export const keySummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  hasPassphrase: z.boolean(),
  note: z.string().optional(),
  exists: z.boolean(),
  usedBy: z.array(z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export const keyPayloadSchema = z.object({
  name: z.string().optional(),
  path: z.string().optional(),
  passphrase: z.string().nullable().optional(),
  note: z.string().optional(),
})

export const execResultSchema = z.object({
  success: z.boolean(),
  exitCode: z.number().int().nullable(),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number(),
  error: z.string().optional(),
})

export const clusterResultSchema = z.object({
  alias: z.string(),
  ok: z.boolean(),
  exitCode: z.number().int().nullable().optional(),
  timedOut: z.boolean().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  durationMs: z.number().optional(),
  error: z.string().optional(),
})

export const remoteEntrySchema = z.object({
  name: z.string(),
  type: z.enum(['dir', 'file', 'other']),
  size: z.number(),
  mtimeMs: z.number(),
  mode: z.number().optional(),
})

export const tunnelInfoSchema = z.object({
  id: z.string(),
  alias: z.string(),
  localPort: z.number().int(),
  remoteHost: z.string(),
  remotePort: z.number().int(),
  state: z.enum(['forwarding', 'connecting', 'failed']),
  error: z.string().optional(),
  startedAt: z.number(),
})

export const testResultSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number().optional(),
  error: z.string().optional(),
})

export const importSkipSchema = z.object({
  name: z.string(),
  reason: z.enum(['wildcard', 'existing', 'match', 'invalid']),
})

export const importResultSchema = z.object({
  parsed: z.number().int(),
  added: z.number().int(),
  skipped: z.number().int(),
  skippedBlocks: z.array(importSkipSchema),
})

export const dshImportResultSchema = z.object({
  imported: z.number().int(),
  skipped: z.number().int(),
  keysImported: z.number().int(),
  error: z.string().optional(),
})

export const transferProgressSchema = z.object({
  phase: z.enum(['connecting', 'transferring', 'done', 'error']),
  file: z.string(),
  transferred: z.number(),
  total: z.number(),
  percent: z.number(),
  speedBps: z.number().optional(),
  error: z.string().optional(),
})

export const terminalSessionSchema = z.object({
  id: z.string(),
  alias: z.string(),
  status: z.enum(['connecting', 'open', 'exited', 'error']),
  createdAt: z.number(),
  lastActivityAt: z.number(),
  cols: z.number().int(),
  rows: z.number().int(),
  terminalId: z.string().optional(),
  workspaceId: z.string().optional(),
  error: z.string().optional(),
})

export const terminalLaunchSchema = z.object({
  sessionId: z.string(),
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  name: z.string(),
  cols: z.number().int(),
  rows: z.number().int(),
})

/* -------------------------------------------------------------- host calls */

export const hostsListRpc = defineRpc({
  name: 'ssh.hosts.list',
  input: z.object({ query: z.string().optional() }),
  output: z.object({ hosts: z.array(panelHostSchema) }),
})

export const hostsCreateRpc = defineRpc({
  name: 'ssh.hosts.create',
  input: hostCreateSchema,
  output: z.object({ host: panelHostSchema }),
})

export const hostsUpdateRpc = defineRpc({
  name: 'ssh.hosts.update',
  input: z.object({ alias: z.string().min(1), patch: hostPatchSchema }),
  output: z.object({ host: panelHostSchema }),
})

export const hostsDeleteRpc = defineRpc({
  name: 'ssh.hosts.delete',
  input: z.object({ alias: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
})

export const hostsTestRpc = defineRpc({
  name: 'ssh.hosts.test',
  input: z.object({ alias: z.string().min(1) }),
  output: testResultSchema,
})

export const hostsImportRpc = defineRpc({
  name: 'ssh.hosts.import',
  input: z.object({}),
  output: importResultSchema,
})

export const hostsImportDshRpc = defineRpc({
  name: 'ssh.hosts.import-dsh',
  input: z.object({}),
  output: dshImportResultSchema,
})

/* --------------------------------------------------------------- key calls */

export const keysListRpc = defineRpc({
  name: 'ssh.keys.list',
  input: z.object({}),
  output: z.object({ keys: z.array(keySummarySchema) }),
})

export const keysCreateRpc = defineRpc({
  name: 'ssh.keys.create',
  input: keyPayloadSchema,
  output: z.object({ key: keySummarySchema }),
})

export const keysUpdateRpc = defineRpc({
  name: 'ssh.keys.update',
  input: z.object({ id: z.string().min(1), patch: keyPayloadSchema }),
  output: z.object({ key: keySummarySchema }),
})

export const keysDeleteRpc = defineRpc({
  name: 'ssh.keys.delete',
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
})

/* --------------------------------------------------------------- operations */

export const execRpc = defineRpc({
  name: 'ssh.exec',
  input: z.object({
    alias: z.string().min(1),
    command: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  output: execResultSchema,
})

export const clusterRpc = defineRpc({
  name: 'ssh.cluster',
  input: z.object({
    command: z.string().min(1),
    aliases: z.array(z.string()).optional(),
    environment: z.string().optional(),
    tags: z.array(z.string()).optional(),
    timeoutMs: z.number().int().positive().optional(),
    maxWorkers: z.number().int().positive().optional(),
  }),
  output: z.object({ results: z.array(clusterResultSchema) }),
})

export const lsRpc = defineRpc({
  name: 'ssh.sftp.list',
  input: z.object({ alias: z.string().min(1), path: z.string() }),
  output: z.object({ entries: z.array(remoteEntrySchema) }),
})

export const tunnelRpc = defineRpc({
  name: 'ssh.tunnel',
  input: z.object({
    action: z.enum(['list', 'start', 'stop', 'stop-all']),
    alias: z.string().optional(),
    remotePort: z.number().int().min(1).max(65535).optional(),
    remoteHost: z.string().optional(),
    localPort: z.number().int().min(1).max(65535).optional(),
    tunnelId: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    tunnel: tunnelInfoSchema.optional(),
    tunnels: z.array(tunnelInfoSchema).optional(),
    stopped: z.number().int().optional(),
    error: z.string().optional(),
  }),
})

/* --------------------------------------------------------------- transfers */

export const transferUploadDaemonRpc = defineRpc({
  name: 'ssh.transfer.upload-daemon',
  input: z.object({
    alias: z.string().min(1),
    localPath: z.string().min(1),
    remotePath: z.string().min(1),
    recursive: z.boolean().optional(),
  }),
  output: z.object({ bytes: z.number(), files: z.number() }),
})

export const transferDownloadDaemonRpc = defineRpc({
  name: 'ssh.transfer.download-daemon',
  input: z.object({
    alias: z.string().min(1),
    remotePath: z.string().min(1),
    localPath: z.string().min(1),
  }),
  output: z.object({ bytes: z.number() }),
})

export const transferUploadBeginRpc = defineRpc({
  name: 'ssh.transfer.upload-begin',
  input: z.object({
    alias: z.string().min(1),
    remotePath: z.string().min(1),
    name: z.string(),
    totalBytes: z.number().int().nonnegative(),
  }),
  output: z.object({ transferId: z.string() }),
})

export const transferUploadChunkRpc = defineRpc({
  name: 'ssh.transfer.upload-chunk',
  input: z.instanceof(Uint8Array),
  output: z.object({ received: z.number() }),
})

export const transferUploadCommitRpc = defineRpc({
  name: 'ssh.transfer.upload-commit',
  input: z.object({ transferId: z.string().min(1) }),
  output: z.object({ bytes: z.number() }),
})

export const transferUploadAbortRpc = defineRpc({
  name: 'ssh.transfer.upload-abort',
  input: z.object({ transferId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
})

export const transferDownloadBeginRpc = defineRpc({
  name: 'ssh.transfer.download-begin',
  input: z.object({ alias: z.string().min(1), remotePath: z.string().min(1) }),
  output: z.object({ transferId: z.string(), name: z.string(), size: z.number() }),
})

export const transferDownloadChunkRpc = defineRpc({
  name: 'ssh.transfer.download-chunk',
  input: z.object({
    transferId: z.string().min(1),
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive(),
  }),
  output: z.instanceof(Uint8Array),
})

export const transferDownloadEndRpc = defineRpc({
  name: 'ssh.transfer.download-end',
  input: z.object({ transferId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
})

/* --------------------------------------------------------------- terminal */

export const terminalOpenRpc = defineRpc({
  name: 'ssh.terminal.open',
  input: z.object({
    alias: z.string().min(1),
    cols: z.number().int().min(2).max(1000).optional(),
    rows: z.number().int().min(1).max(1000).optional(),
  }),
  output: terminalLaunchSchema,
})

export const terminalBindRpc = defineRpc({
  name: 'ssh.terminal.bind',
  input: z.object({
    sessionId: z.string().min(1),
    terminalId: z.string().min(1),
    workspaceId: z.string().min(1),
  }),
  output: z.object({ ok: z.boolean() }),
})

export const terminalListRpc = defineRpc({
  name: 'ssh.terminal.list',
  input: z.object({}),
  output: z.object({ sessions: z.array(terminalSessionSchema) }),
})

export const terminalCloseRpc = defineRpc({
  name: 'ssh.terminal.close',
  input: z.object({ sessionId: z.string().min(1) }),
  output: z.object({ ok: z.boolean() }),
})

export const terminalWatch = defineSubscription({
  name: 'ssh.terminal.watch',
  input: z.object({}),
  event: z.object({ sessions: z.array(terminalSessionSchema) }),
})

export const transferWatch = defineSubscription({
  name: 'ssh.transfer.watch',
  input: z.object({ transferId: z.string().min(1) }),
  event: transferProgressSchema,
})
