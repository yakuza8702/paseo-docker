/**
 * Paseo home and plugin data paths.
 *
 * Paseo stores daemon state under `$PASEO_HOME` (default `~/.paseo`). This
 * plugin keeps its own private directory there: hosts and managed keys are a
 * user-owned JSON file with `0600` mode, exactly like the DSH store it ports.
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Expand a leading `~` in a filesystem path. */
export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/** Resolve the Paseo daemon home. */
export function paseoHome(): string {
  const raw = process.env.PASEO_HOME?.trim()
  if (raw !== undefined && raw !== '') {
    const expanded = expandHome(raw)
    return isAbsolute(expanded) ? expanded : join(process.cwd(), expanded)
  }
  return join(homedir(), '.paseo')
}

/** This plugin's private data directory. */
export function pluginDataDir(): string {
  return join(paseoHome(), 'plugin-paseo-ssh')
}

/** Host store path. */
export function hostStorePath(): string {
  return join(pluginDataDir(), 'hosts.json')
}

/** The user's standard OpenSSH config path. */
export function sshConfigPath(): string {
  return join(homedir(), '.ssh', 'config')
}

/** The DSH store this plugin can import once. */
export function dshStorePath(): string {
  const raw = process.env.DSH_HOME?.trim()
  const home = raw !== undefined && raw !== '' ? expandHome(raw) : join(homedir(), '.dsh')
  return join(home, 'dsh-ssh.json')
}
