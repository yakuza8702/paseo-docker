/** Wire types shared by the daemon and the Paseo client. */

export interface PortMapping {
  hostIp?: string
  hostPort?: number
  hostPortRange?: [number, number]
  containerPort: number
  containerPortRange?: [number, number]
  protocol: string
}

export interface ContainerSummary {
  id: string
  shortId: string
  name: string
  image: string
  state: string
  status: string
  health: string | null
  createdAt: string | null
  runningFor: string
  ports: PortMapping[]
  networks: string[]
  composeProject: string | null
  composeService: string | null
  size: string
  exitCode: number | null
}

export type AttentionReason = 'unhealthy' | 'restarting' | 'oom' | 'exit-nonzero' | 'dead'

export interface AttentionItem {
  id: string
  shortId: string
  name: string
  image: string
  state: string
  health: string | null
  status: string
  reasons: AttentionReason[]
  exitCode: number | null
  oomKilled: boolean
  restartCount: number | null
  startedAt: string | null
  finishedAt: string | null
}

export interface ContainerStats {
  id: string
  shortId: string
  name: string
  cpuPercent: number | null
  memPercent: number | null
  memUsed: number | null
  memLimit: number | null
  memUsage: string
  netRx: number | null
  netTx: number | null
  netIO: string
  blockRead: number | null
  blockWrite: number | null
  blockIO: string
  pids: number | null
}

export interface ContainerEvent {
  action: string
  name: string
  image: string
  composeProject: string | null
  time: number | null
  exitCode: number | null
}

export interface MountInfo {
  type: string
  source: string
  destination: string
  mode: string
  readWrite: boolean
}

export interface ContainerDetail {
  id: string
  shortId: string
  name: string
  image: string
  imageId: string
  state: string
  status: string
  health: string | null
  healthLogTail: string | null
  created: string | null
  startedAt: string | null
  finishedAt: string | null
  exitCode: number | null
  oomKilled: boolean
  restartCount: number | null
  restartPolicy: string | null
  platform: string
  pid: number | null
  ports: PortMapping[]
  mounts: MountInfo[]
  networks: { name: string; ip: string | null }[]
  command: string
  entrypoint: string
  workingDir: string
  user: string
  composeProject: string | null
  composeService: string | null
  labels: Record<string, string>
}

export interface ImageSummary {
  id: string
  shortId: string
  repository: string
  tag: string
  reference: string
  size: number | null
  sizeText: string
  createdAt: string
  createdSince: string
  dangling: boolean
}

export interface ImageDetail {
  id: string
  shortId: string
  repoTags: string[]
  repoDigests: string[]
  size: number | null
  virtualSize: number | null
  created: string
  architecture: string
  os: string
  entrypoint: string
  command: string
  workingDir: string
  user: string
  exposedPorts: string[]
  volumes: string[]
  layers: string[]
  layerCount: number
  labels: Record<string, string>
}

export interface ImageHistoryEntry {
  id: string
  shortId: string
  created: string
  createdSince: string
  createdBy: string
  size: number | null
  sizeText: string
  comment: string
  tags: string[]
}

export interface NetworkSummary {
  id: string
  shortId: string
  name: string
  driver: string
  scope: string
  internal: boolean
  ipv6: boolean
}

export interface NetworkDetail {
  id: string
  shortId: string
  name: string
  driver: string
  scope: string
  created: string
  internal: boolean
  attachable: boolean
  ingress: boolean
  enableIpv6: boolean
  subnets: { subnet: string; gateway: string }[]
  options: Record<string, string>
  labels: Record<string, string>
  containers: { id: string; shortId: string; name: string; ipv4: string; ipv6: string; mac: string }[]
}

export interface VolumeSummary {
  name: string
  driver: string
  scope: string
  mountpoint: string
}

export interface VolumeDetail {
  name: string
  driver: string
  scope: string
  mountpoint: string
  created: string
  options: Record<string, string>
  labels: Record<string, string>
}

export interface DockerTarget {
  name: string
  kind: 'local' | 'ssh'
  book?: string
  host?: string
  port?: number
  username?: string
  auth?: 'agent' | 'key' | 'password'
  keyPath?: string
  password?: string
  passphrase?: string
  agentForward?: boolean
}

/** Secret-free target projection for the client. */
export interface TargetSummary {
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
}

export interface HostKeyRecord {
  host: string
  port: number
  fingerprints: string[]
}

export type ProbeResult = {
  ok: boolean
  bin: string
  serverVersion: string | null
  error: string | null
  target: string
  timedOut: boolean
}

export type LogsResult = { id: string; text: string; truncated: boolean }

export type ExecResult = {
  id: string
  command: string
  code: number | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
}

export type ActionResult = { id: string; action: string; message: string }

export type PullResult = {
  ref: string
  code: number | null
  text: string
  truncated: boolean
  durationMs: number
}

export type LogGrepLine = {
  seq: number
  stream: 'out' | 'err'
  text: string
  hit: boolean
  highlight: string | null
}

export type LogGrepResult = {
  id: string
  matched: number
  scanned: number
  returned: number
  limited: boolean
  truncated: boolean
  contextLines: number
  lines: LogGrepLine[]
}
