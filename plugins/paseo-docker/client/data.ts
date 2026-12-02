/** Data loading hooks for the Docker screen. */

import { useRpc } from '@getpaseo/plugin/client'
import { useEffect, useRef, useState } from 'react'

import {
  attentionRpc,
  configRpc,
  containersRpc,
  diskRpc,
  imagesRpc,
  networksRpc,
  volumesRpc,
} from '../shared/contracts'
import type {
  AttentionItem,
  ContainerSummary,
  ImageSummary,
  NetworkSummary,
  VolumeSummary,
} from '../shared/types'
import { errorMessage } from './format'

export interface DockerConfig {
  targets: {
    name: string
    kind: 'local' | 'ssh'
    book: string
    host: string
    port: number
    username: string
    auth: 'agent' | 'key' | 'password'
    keyPath: string
    agentForward: boolean
    passwordSet: boolean
    passphraseSet: boolean
    capabilities?: { allowMutations: boolean; allowExec: boolean }
  }[]
  hostKeys: { host: string; port: number; fingerprints: string[] }[]
  toolsRegistered: string[]
  storagePath: string
  sshBookAvailable: boolean
  profile: 'default' | 'dind'
  localOnly: boolean
  grants: {
    allowMutations: GrantInfo
    allowExec: GrantInfo
  }
}

export interface GrantInfo {
  capability: 'allowMutations' | 'allowExec'
  granted: boolean
  source: 'env' | 'file' | null
  grantedAt: string | null
  pendingCommand: string | null
  expiresAt: string | null
  envName: string
}

export interface RemoteState<T> {
  data: T | null
  error: string | null
  loading: boolean
  reload(): void
}

/** Run an RPC whenever the dependency key changes; keep the previous value while loading. */
export function useRemote<T>(
  load: () => Promise<T>,
  key: string,
  intervalMs = 0,
): RemoteState<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  const generation = useRef(0)
  const keyRef = useRef(key)

  useEffect(() => {
    const current = generation.current + 1
    generation.current = current
    let cancelled = false
    setLoading(true)
    if (keyRef.current !== key) {
      keyRef.current = key
      setData(null)
    }
    load().then(value => {
      if (cancelled || generation.current !== current) return
      setData(value)
      setError(null)
    }).catch(cause => {
      if (cancelled || generation.current !== current) return
      setError(errorMessage(cause))
    }).finally(() => {
      if (cancelled || generation.current !== current) return
      setLoading(false)
    })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick])

  useEffect(() => {
    if (intervalMs <= 0) return
    const timer = setInterval(() => setTick(value => value + 1), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])

  return { data, error, loading, reload: () => setTick(value => value + 1) }
}

export function useDockerConfig(): RemoteState<DockerConfig> {
  const load = useRpc(configRpc)
  return useRemote(() => load({}) as Promise<DockerConfig>, 'config')
}

export function useContainers(target: string, all: boolean, intervalMs: number, generation: number): RemoteState<ContainerSummary[]> {
  const load = useRpc(containersRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target, all }) as { containers?: ContainerSummary[] }
    return result.containers ?? []
  }, `${target}|${String(all)}|${String(generation)}`, intervalMs)
}

export function useAttention(target: string, intervalMs: number, generation: number): RemoteState<AttentionItem[]> {
  const load = useRpc(attentionRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target }) as { items?: AttentionItem[] }
    return result.items ?? []
  }, `${target}|${String(generation)}`, intervalMs)
}

export function useImages(target: string, generation: number): RemoteState<ImageSummary[]> {
  const load = useRpc(imagesRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target }) as { images?: ImageSummary[] }
    return result.images ?? []
  }, `${target}|${String(generation)}`)
}

export interface DiskRow {
  type: string
  totalCount: number | null
  activeCount: number | null
  size: string
  reclaimable: string
}

export function useDisk(target: string, generation: number): RemoteState<DiskRow[]> {
  const load = useRpc(diskRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target }) as { rows?: DiskRow[] }
    return result.rows ?? []
  }, `${target}|${String(generation)}`)
}

export function useNetworks(target: string, generation: number): RemoteState<NetworkSummary[]> {
  const load = useRpc(networksRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target }) as { networks?: NetworkSummary[] }
    return result.networks ?? []
  }, `${target}|${String(generation)}`)
}

export function useVolumes(target: string, generation: number): RemoteState<VolumeSummary[]> {
  const load = useRpc(volumesRpc)
  return useRemote(async () => {
    const result = await load({ target: target === '' ? undefined : target }) as { volumes?: VolumeSummary[] }
    return result.volumes ?? []
  }, `${target}|${String(generation)}`)
}

/** Multi-target overview data. Each target lands independently. */
export interface OverviewContainerGroup {
  target: string
  label: string
  ok: boolean
  error?: string
  loading?: boolean
  data?: ContainerSummary[]
}

export interface OverviewAttentionGroup {
  target: string
  label: string
  ok: boolean
  error?: string
  loading?: boolean
  data?: { items: AttentionItem[]; total: number; truncated: boolean; degraded: boolean }
}

export function useOverview(
  targets: { name: string; kind: 'local' | 'ssh'; book?: string; host?: string; username?: string }[],
  enabled: boolean,
  generation: number,
  intervalMs: number,
): {
  containers: OverviewContainerGroup[]
  groups: OverviewAttentionGroup[]
  loading: boolean
  reload(): void
} {
  const loadContainers = useRpc(containersRpc)
  const loadAttention = useRpc(attentionRpc)
  const [containers, setContainers] = useState<OverviewContainerGroup[]>([])
  const [groups, setGroups] = useState<OverviewAttentionGroup[]>([])
  const [loading, setLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const key = targets.map(target => target.name).join('|')

  useEffect(() => {
    if (!enabled || targets.length === 0) {
      setContainers([])
      setGroups([])
      setLoading(false)
      return
    }
    let cancelled = false
    const labelOf = (target: (typeof targets)[number]): string =>
      target.kind === 'local'
        ? 'local'
        : (target.book !== undefined && target.book !== '' ? `book:${target.book}` : `${target.username ?? ''}@${target.host ?? ''}`)
    setContainers(previous => targets.map(target => {
      const old = previous.find(group => group.target === target.name)
      return { target: target.name, label: labelOf(target), ok: true, loading: true, ...(old?.data === undefined ? {} : { data: old.data }) }
    }))
    setGroups(previous => targets.map(target => {
      const old = previous.find(group => group.target === target.name)
      return { target: target.name, label: labelOf(target), ok: true, loading: true, ...(old?.data === undefined ? {} : { data: old.data }) }
    }))
    setLoading(true)
    let remaining = targets.length * 2
    const done = (): void => {
      remaining -= 1
      if (remaining <= 0 && !cancelled) setLoading(false)
    }
    for (const target of targets) {
      loadContainers({ target: target.name, all: true }).then(result => {
        if (cancelled) return
        const data = (result as { containers?: ContainerSummary[] }).containers ?? []
        setContainers(previous => previous.map(group => group.target === target.name ? { ...group, loading: false, ok: true, data } : group))
      }).catch(cause => {
        if (cancelled) return
        setContainers(previous => previous.map(group => group.target === target.name ? { ...group, loading: false, ok: false, error: errorMessage(cause) } : group))
      }).finally(done)
      loadAttention({ target: target.name }).then(result => {
        if (cancelled) return
        const data = (result as { items?: AttentionItem[]; total?: number; truncated?: boolean; degraded?: boolean })
        setGroups(previous => previous.map(group => group.target === target.name
          ? { ...group, loading: false, ok: true, data: { items: data.items ?? [], total: data.total ?? 0, truncated: data.truncated === true, degraded: data.degraded === true } }
          : group))
      }).catch(cause => {
        if (cancelled) return
        setGroups(previous => previous.map(group => group.target === target.name ? { ...group, loading: false, ok: false, error: errorMessage(cause) } : group))
      }).finally(done)
    }
    const timer = intervalMs > 0 ? setInterval(() => setTick(value => value + 1), intervalMs) : null
    return () => {
      cancelled = true
      if (timer !== null) clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, generation, tick, intervalMs])

  return { containers, groups, loading, reload: () => setTick(value => value + 1) }
}
