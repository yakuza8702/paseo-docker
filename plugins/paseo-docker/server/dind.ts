/**
 * Pinned local endpoint for the DinD profile.
 *
 * The plugin normally lets the operator choose `dockerBin` and inherits the
 * daemon environment, including `DOCKER_CONTEXT`, `DOCKER_CONFIG` and TLS
 * variables. In the DinD profile those are deployment-controlled: a settings
 * change or a user Docker config must not redirect commands to the host engine
 * or another target.
 *
 * Every local Docker invocation is therefore pinned to:
 *   - the absolute /usr/bin/docker binary;
 *   - an explicit --host supplied by the deployment;
 *   - an empty --config directory (no user context/credential/TLS redirects);
 *   - a scrubbed environment with DOCKER_CONTEXT removed.
 *
 * The same pin is applied to one-shot and streaming runs by createRunner.
 */

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { paseoHome } from './store'

export const DIND_DOCKER_BIN = '/usr/bin/docker'
export const DIND_DEFAULT_HOST = 'unix:///run/paseo-dind/docker.sock'

const ENDPOINT_RE = /^(unix|tcp):\/\/[^\s]+$/

function truthy(value: string | undefined): boolean {
  if (value === undefined) return false
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

export interface DindLocalEndpoint {
  /** Absolute binary, regardless of the dockerBin setting. */
  bin: string
  /** Explicit --host value from the deployment. */
  host: string
  /** Global Docker CLI flags inserted before the subcommand. */
  globalArgs: string[]
  /** Scrubbed environment for the child process. */
  env: NodeJS.ProcessEnv
  /** Empty per-profile config directory used by --config/DOCKER_CONFIG. */
  configDir: string
}

export function dindLocalEndpoint(): DindLocalEndpoint {
  const host = (process.env.PASEO_DOCKER_DIND_HOST ?? DIND_DEFAULT_HOST).trim()
  if (!ENDPOINT_RE.test(host)) {
    throw new Error(`PASEO_DOCKER_DIND_HOST is not a unix:// or tcp:// endpoint: ${host}`)
  }

  const tlsVerify = truthy(process.env.PASEO_DOCKER_DIND_TLS_VERIFY)
  const certPath = (process.env.PASEO_DOCKER_DIND_CERT_PATH ?? '').trim()
  if (tlsVerify && certPath === '') {
    throw new Error('PASEO_DOCKER_DIND_TLS_VERIFY is set but PASEO_DOCKER_DIND_CERT_PATH is empty')
  }

  const configDir = join(paseoHome(), 'plugin-paseo-docker', 'dind-docker-config')
  mkdirSync(configDir, { recursive: true, mode: 0o700 })

  const globalArgs = ['--host', host, '--config', configDir]
  if (tlsVerify) {
    globalArgs.push(
      '--tlsverify',
      '--tlscacert', join(certPath, 'ca.pem'),
      '--tlscert', join(certPath, 'cert.pem'),
      '--tlskey', join(certPath, 'key.pem'),
    )
  }

  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.DOCKER_CONTEXT
  delete env.DOCKER_HOST
  delete env.DOCKER_CONFIG
  delete env.DOCKER_TLS_VERIFY
  delete env.DOCKER_CERT_PATH
  env.DOCKER_HOST = host
  env.DOCKER_CONFIG = configDir
  if (tlsVerify) {
    env.DOCKER_TLS_VERIFY = '1'
    env.DOCKER_CERT_PATH = certPath
  }

  return { bin: DIND_DOCKER_BIN, host, globalArgs, env, configDir }
}

/** Replace the caller's binary with the pinned one and inject global flags. */
export function pinLocalArgv(argv: string[], endpoint: DindLocalEndpoint): string[] {
  if (argv.length === 0) throw new Error('pinLocalArgv needs at least one argv element')
  return [endpoint.bin, ...endpoint.globalArgs, ...argv.slice(1)]
}

/** Environment copy for runLocal/runLocalStream. */
export function pinLocalEnv(endpoint: DindLocalEndpoint): NodeJS.ProcessEnv {
  return { ...endpoint.env }
}
