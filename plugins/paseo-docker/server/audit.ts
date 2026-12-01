/**
 * Capability-use audit.
 *
 * Every mutation or exec that passes the capability switch writes one
 * key=value line to the daemon's stdout, so the plugin logs answer "what was
 * this permission used for" next to "who authorized it".
 *
 * A 403-style refusal is not a use and is not logged. A Docker error is a use:
 * ok=false plus a truncated detail.
 */

export type CapabilityName = 'allowMutations' | 'allowExec'
export type CapabilityUseSource = 'rpc' | 'tool'
export type CapabilityUseAction =
  | 'container.start'
  | 'container.stop'
  | 'container.restart'
  | 'container.remove'
  | 'image.remove'
  | 'image.prune'
  | 'image.pull'
  | 'network.remove'
  | 'network.prune'
  | 'volume.remove'
  | 'volume.prune'
  | 'exec'

export interface CapabilityUseFields {
  capability: CapabilityName
  source: CapabilityUseSource
  action: CapabilityUseAction
  target: string
  ref?: string
}

export interface CapabilityUseLine extends CapabilityUseFields {
  ok?: boolean
  durationMs?: number
  detail?: string
  event?: 'start' | 'end'
  reason?: string
  code?: number | null
}

export const AUDIT_DETAIL_MAX_CHARS = 200

export function sanitizeAuditValue(text: string, maxChars = AUDIT_DETAIL_MAX_CHARS): string {
  const clipped = text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1))}…` : text
  return clipped.replace(/[\u0000-\u001f\u007f]/g, character => {
    switch (character) {
      case '\n': return '\\n'
      case '\r': return '\\r'
      case '\t': return '\\t'
      default: return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`
    }
  })
}

function format(line: CapabilityUseLine): string {
  const parts = [
    `capability=${line.capability}`,
    `source=${line.source}`,
    `action=${line.action}`,
    `target=${sanitizeAuditValue(line.target, 80)}`,
  ]
  if (line.ref !== undefined) parts.push(`ref=${sanitizeAuditValue(line.ref, 128)}`)
  if (line.event !== undefined) parts.push(`event=${line.event}`)
  if (line.ok !== undefined) parts.push(`ok=${String(line.ok)}`)
  if (line.durationMs !== undefined) parts.push(`durationMs=${String(line.durationMs)}`)
  if (line.reason !== undefined) parts.push(`reason=${sanitizeAuditValue(line.reason, 80)}`)
  if (line.code !== undefined && line.code !== null) parts.push(`code=${String(line.code)}`)
  if (line.detail !== undefined && line.detail !== '') parts.push(`detail=${sanitizeAuditValue(line.detail)}`)
  return `[paseo-docker] capability-use: ${parts.join(' ')}`
}

export function auditCapabilityUse(fields: CapabilityUseLine): void {
  console.log(format(fields))
}

/** Wrap a gated call: time it, audit success and failure, rethrow the failure. */
export async function audited<T>(
  fields: CapabilityUseFields,
  run: () => Promise<T>,
  detailOf?: (result: T) => string | undefined,
): Promise<T> {
  const started = Date.now()
  try {
    const result = await run()
    const detail = detailOf?.(result)
    auditCapabilityUse({ ...fields, ok: true, durationMs: Date.now() - started, ...(detail === undefined ? {} : { detail }) })
    return result
  } catch (error) {
    auditCapabilityUse({
      ...fields,
      ok: false,
      durationMs: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}
