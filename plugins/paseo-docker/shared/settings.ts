/**
 * Persisted settings for the Docker plugin.
 *
 * Targets and host-key records live in a daemon-side store
 * (`$PASEO_HOME/plugin-paseo-docker/targets.json`, mode 0600) for the same
 * reason the SSH port does: Paseo settings documents are readable by every
 * authorized client, and a target may carry a password or passphrase.
 * Only configuration that is safe to show lives here.
 */

import { defineSettings } from '@getpaseo/plugin'
import { z } from 'zod'

export const dockerSettings = defineSettings({
  id: 'preferences',
  scope: 'host',
  version: 1,
  schema: z.object({
    /** Master switch beside Paseo's own enable/disable. */
    enabled: z.boolean().default(true),
    /** Inject a capability announcement into each agent's system prompt. */
    announceToAgent: z.boolean().default(true),
    /** Docker CLI name or absolute path (podman works when its output matches). */
    dockerBin: z.string().default('docker'),
    /** Allow container start/stop/restart/remove and image mutations. */
    allowMutations: z.boolean().default(false),
    /** Allow the plugin's one-shot docker exec channel. */
    allowExec: z.boolean().default(false),
    /** Default one-shot exec timeout, seconds (1-120). */
    execTimeoutSec: z.number().int().min(1).max(120).default(30),
    /** Panel stats refresh interval, seconds (1-60). */
    pollIntervalSec: z.number().int().min(1).max(60).default(5),
    /** Default log tail line count (1-5000). */
    logTailDefault: z.number().int().min(1).max(5000).default(200),
    /** Output cap for one command, KB (1-8192). */
    maxOutputKb: z.number().int().min(1).max(8192).default(512),
    /** Allow an SSH connection-book entry's ProxyCommand to run. */
    allowProxyCommand: z.boolean().default(false),
  }),
})

export type DockerSettingsValues = z.infer<typeof dockerSettings.schema>

export const EMPTY_DOCKER_VALUES: DockerSettingsValues = dockerSettings.schema.parse({})
