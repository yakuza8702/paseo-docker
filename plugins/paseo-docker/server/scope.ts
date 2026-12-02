/**
 * DinD profile scope.
 *
 * DinD has its own grants and pins its local Docker endpoint. Its SSH runners
 * allow diagnostics only. PASEO_DOCKER_LOCAL_ONLY=1 additionally hides and
 * refuses SSH targets in either profile.
 */

const TRUTHY = new Set(['1', 'true', 'yes', 'on'])

function envTruthy(name: string): boolean {
  const raw = process.env[name]
  return raw !== undefined && TRUTHY.has(raw.trim().toLowerCase())
}

/** True inside the dedicated Docker-in-Docker compose profile. */
export function dindProfile(): boolean {
  return envTruthy('PASEO_DOCKER_DIND')
}

/** True when only the daemon machine's local engine may be used. */
export function localOnly(): boolean {
  return envTruthy('PASEO_DOCKER_LOCAL_ONLY')
}

export function isLocalTarget(target: { kind?: string } | null | undefined): boolean {
  return target?.kind === 'local'
}

/**
 * Refuse an SSH target while the local-only scope is active. Local targets are
 * always allowed, so callers can use this as an invariant check.
 */
export function assertTargetAllowed(target: { kind?: string; name?: string }): void {
  if (!localOnly() || isLocalTarget(target)) return
  const name = (target.name ?? '').trim()
  throw new Error(
    `This Docker profile exposes only the local engine; ${name === '' ? 'the SSH target' : `target "${name}"`} is not available.`,
  )
}

/** Hide SSH targets from every read path while the local-only scope is active. */
export function filterTargets<T extends { kind: string }>(targets: T[]): T[] {
  return localOnly() ? targets.filter(target => target.kind === 'local') : targets
}
