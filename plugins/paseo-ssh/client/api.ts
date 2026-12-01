/** Typed RPC handles and small formatting helpers for the SSH screen. */

import { useRpc } from '@getpaseo/plugin/client'
import {
  clusterRpc,
  execRpc,
  hostsCreateRpc,
  hostsDeleteRpc,
  hostsImportDshRpc,
  hostsImportRpc,
  hostsListRpc,
  hostsTestRpc,
  hostsUpdateRpc,
  keysCreateRpc,
  keysDeleteRpc,
  keysListRpc,
  keysUpdateRpc,
  lsRpc,
  terminalBindRpc,
  terminalCloseRpc,
  terminalListRpc,
  terminalOpenRpc,
  transferDownloadBeginRpc,
  transferDownloadChunkRpc,
  transferDownloadDaemonRpc,
  transferDownloadEndRpc,
  transferUploadAbortRpc,
  transferUploadBeginRpc,
  transferUploadChunkRpc,
  transferUploadCommitRpc,
  transferUploadDaemonRpc,
  tunnelRpc,
} from '../shared/contracts'

/** All RPC functions the screen uses. */
export function useSshApi() {
  return {
    listHosts: useRpc(hostsListRpc),
    createHost: useRpc(hostsCreateRpc),
    updateHost: useRpc(hostsUpdateRpc),
    deleteHost: useRpc(hostsDeleteRpc),
    testHost: useRpc(hostsTestRpc),
    importHosts: useRpc(hostsImportRpc),
    importDshHosts: useRpc(hostsImportDshRpc),
    listKeys: useRpc(keysListRpc),
    createKey: useRpc(keysCreateRpc),
    updateKey: useRpc(keysUpdateRpc),
    deleteKey: useRpc(keysDeleteRpc),
    exec: useRpc(execRpc),
    cluster: useRpc(clusterRpc),
    ls: useRpc(lsRpc),
    tunnel: useRpc(tunnelRpc),
    uploadDaemon: useRpc(transferUploadDaemonRpc),
    downloadDaemon: useRpc(transferDownloadDaemonRpc),
    uploadBegin: useRpc(transferUploadBeginRpc),
    uploadChunk: useRpc(transferUploadChunkRpc),
    uploadCommit: useRpc(transferUploadCommitRpc),
    uploadAbort: useRpc(transferUploadAbortRpc),
    downloadBegin: useRpc(transferDownloadBeginRpc),
    downloadChunk: useRpc(transferDownloadChunkRpc),
    downloadEnd: useRpc(transferDownloadEndRpc),
    terminalOpen: useRpc(terminalOpenRpc),
    terminalBind: useRpc(terminalBindRpc),
    terminalList: useRpc(terminalListRpc),
    terminalClose: useRpc(terminalCloseRpc),
  }
}

export type SshApi = ReturnType<typeof useSshApi>

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function splitList(text: string): string[] {
  return text.split(',').map(part => part.trim()).filter(part => part !== '')
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export function joinRemotePath(dir: string, name: string): string {
  const base = dir.endsWith('/') ? dir : dir + '/'
  return base + name
}

export function parentOf(dir: string): string {
  const trimmed = dir.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index <= 0) return '/'
  return trimmed.slice(0, index)
}

export function shortTime(ms: number): string {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? '-' : date.toLocaleString()
}
