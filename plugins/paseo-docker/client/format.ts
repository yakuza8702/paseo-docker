/** Presentation helpers shared by the Docker surfaces. */

import type { PortMapping } from '../shared/types'

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let size = value / 1024
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit += 1
  }
  return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`
}

export function formatPercent(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : `${value.toFixed(2)}%`
}

export function portText(port: PortMapping): string {
  const hostPort = port.hostPortRange !== undefined
    ? `${port.hostPortRange[0]}-${port.hostPortRange[1]}`
    : port.hostPort === undefined ? '' : String(port.hostPort)
  const containerPort = port.containerPortRange !== undefined
    ? `${port.containerPortRange[0]}-${port.containerPortRange[1]}`
    : String(port.containerPort)
  return `${hostPort === '' ? '' : `${port.hostIp ?? ''}${hostPort}->`}${containerPort}/${port.protocol}`
}

export function portsText(ports: PortMapping[], networks: string[] = []): string {
  if (ports.length === 0) return networks.includes('host') ? 'host network' : '—'
  return ports.map(portText).join(', ')
}

export function timeText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—'
  return new Date(seconds * 1000).toLocaleTimeString(undefined, { hour12: false })
}

export function stampText(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '—'
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  const date = new Date(time)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function dateText(iso: string | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '—'
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  return new Date(time).toLocaleString()
}

export function stateTone(state: string): 'good' | 'warn' | 'bad' | 'neutral' {
  if (state === 'running') return 'good'
  if (state === 'restarting' || state === 'paused') return 'warn'
  if (state === 'dead') return 'bad'
  return 'neutral'
}

export function healthTone(health: string | null): 'good' | 'warn' | 'bad' | 'neutral' {
  if (health === 'healthy') return 'good'
  if (health === 'unhealthy') return 'bad'
  if (health === 'starting') return 'warn'
  return 'neutral'
}

export function shortId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function downloadFilename(base: string, extension: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `${base}-${stamp}.${extension}`
}
