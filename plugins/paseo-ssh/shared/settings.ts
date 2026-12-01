/** Persisted settings for the Paseo SSH plugin. */

import { defineSettings } from '@getpaseo/plugin'
import { z } from 'zod'

/**
 * Host-scoped plugin settings. `enabled` is Paseo's plugin switch and
 * `terminalFontFamily` belongs to Paseo's own terminal, so neither is repeated.
 */
export const sshSettings = defineSettings({
  id: 'preferences',
  scope: 'host',
  version: 1,
  schema: z.object({
    announceToAgent: z.boolean().default(false),
    connectTimeoutMs: z.number().int().min(1000).max(600000).default(30000),
  }),
})

export type SshSettings = z.infer<typeof sshSettings.schema>

/** Host-scoped preference: which workspace owns SSH terminal tabs. */
export const terminalSettings = defineSettings({
  id: 'terminal',
  scope: 'host',
  version: 1,
  schema: z.object({
    workspaceId: z.string().default(''),
  }),
})

export type TerminalSettings = z.infer<typeof terminalSettings.schema>
