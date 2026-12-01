/**
 * SFTP transfers for two different path spaces:
 *
 * - daemon-local paths: the same semantics as the DSH tools (`engine.upload`
 *   and `engine.download`);
 * - client files: Paseo RPC chunks staged in a private temp file, then handed
 *   to the same engine. Paseo's transport carries a top-level Uint8Array as
 *   binary, so chunks are framed with `shared/chunks.ts`.
 */

import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { CHUNK_SIZE, decodeChunkFrame } from '../shared/chunks'
import type { TransferProgressEvent } from '../shared/protocol'
import type { SshEngine } from './engine'
import { pluginDataDir } from './paseo-home'

const MAX_TRANSFER_BYTES = 4 * 1024 * 1024 * 1024
/** Abandoned staging files are removed after this long. */
const TRANSFER_TTL_MS = 30 * 60_000

interface UploadRecord {
  id: string
  alias: string
  remotePath: string
  path: string
  fd: number
  total: number
  received: number
  name: string
  startedAt: number
  lastEmit: number
  timer?: ReturnType<typeof setTimeout>
}

interface DownloadRecord {
  id: string
  alias: string
  remotePath: string
  path: string
  fd: number
  size: number
  name: string
  timer?: ReturnType<typeof setTimeout>
}

/** Chunked transfer staging and SFTP hand-off. */
export class TransferManager {
  private readonly staging: string
  private readonly uploads = new Map<string, UploadRecord>()
  private readonly downloads = new Map<string, DownloadRecord>()
  private readonly listeners = new Map<string, Set<(event: TransferProgressEvent) => void>>()

  constructor(private readonly engine: SshEngine) {
    this.staging = join(pluginDataDir(), 'staging')
    mkdirSync(this.staging, { recursive: true, mode: 0o700 })
  }

  /** Subscribe to one transfer's progress. */
  subscribe(transferId: string, listener: (event: TransferProgressEvent) => void): () => void {
    const set = this.listeners.get(transferId) ?? new Set()
    set.add(listener)
    this.listeners.set(transferId, set)
    return () => {
      set.delete(listener)
      if (set.size === 0) this.listeners.delete(transferId)
    }
  }

  /** Daemon-local file/tree → remote. */
  async uploadDaemon(alias: string, localPath: string, remotePath: string, recursive = false): Promise<{ bytes: number; files: number }> {
    return this.engine.upload(alias, localPath, remotePath, recursive)
  }

  /** Remote file → daemon-local path. */
  async downloadDaemon(alias: string, remotePath: string, localPath: string): Promise<{ bytes: number }> {
    return this.engine.download(alias, remotePath, localPath)
  }

  /** Start a client-file upload. */
  beginUpload(alias: string, remotePath: string, name: string, totalBytes: number): { transferId: string } {
    if (!remotePath.startsWith('/')) throw new Error('remotePath must be an absolute path')
    if (this.engine.store.find(alias) === undefined) throw new Error(`alias '${alias}' not found — add it first`)
    if (!Number.isFinite(totalBytes) || totalBytes < 0) throw new Error('totalBytes must be a non-negative number')
    if (totalBytes > MAX_TRANSFER_BYTES) throw new Error('transfer is larger than the 4 GiB limit')
    mkdirSync(this.staging, { recursive: true, mode: 0o700 })
    const id = randomBytes(8).toString('hex')
    const path = join(this.staging, `upload-${id}`)
    const fd = openSync(path, 'w', 0o600)
    const timer = setTimeout(() => { this.abortUpload(id) }, TRANSFER_TTL_MS)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.uploads.set(id, {
      id,
      alias,
      remotePath,
      path,
      fd,
      total: totalBytes,
      received: 0,
      name,
      startedAt: Date.now(),
      lastEmit: 0,
      timer,
    })
    this.emit(id, { phase: 'connecting', file: remotePath, transferred: 0, total: totalBytes, percent: 0 })
    return { transferId: id }
  }

  /** Write one framed chunk. */
  writeChunk(frame: Uint8Array): number {
    const { transferId, offset, data } = decodeChunkFrame(frame)
    const upload = this.uploads.get(transferId)
    if (upload === undefined) throw new Error(`transfer '${transferId}' not found`)
    if (data.byteLength === 0) return upload.received
    if (offset + data.byteLength > MAX_TRANSFER_BYTES) throw new Error('transfer is larger than the 4 GiB limit')
    writeSync(upload.fd, data, 0, data.byteLength, offset)
    upload.received = Math.max(upload.received, offset + data.byteLength)
    this.progress(upload, upload.received, upload.total)
    return upload.received
  }

  /** Finish a client upload and SFTP it to the remote path. */
  async commitUpload(transferId: string): Promise<{ bytes: number }> {
    const upload = this.uploads.get(transferId)
    if (upload === undefined) throw new Error(`transfer '${transferId}' not found`)
    this.uploads.delete(transferId)
    if (upload.timer !== undefined) clearTimeout(upload.timer)
    closeSync(upload.fd)
    try {
      this.emit(transferId, { phase: 'connecting', file: upload.remotePath, transferred: 0, total: upload.total, percent: 0 })
      const outcome = await this.engine.upload(upload.alias, upload.path, upload.remotePath, false, progress => {
        this.emit(transferId, progress)
      })
      this.emit(transferId, { phase: 'done', file: upload.remotePath, transferred: outcome.bytes, total: outcome.bytes, percent: 100 })
      return { bytes: outcome.bytes }
    } catch (error) {
      this.emit(transferId, {
        phase: 'error',
        file: upload.remotePath,
        transferred: 0,
        total: upload.total,
        percent: 0,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      this.unlink(upload.path)
      this.listeners.delete(transferId)
    }
  }

  /** Abort a client upload and remove its staging file. */
  abortUpload(transferId: string): boolean {
    const upload = this.uploads.get(transferId)
    if (upload === undefined) return false
    this.uploads.delete(transferId)
    if (upload.timer !== undefined) clearTimeout(upload.timer)
    try { closeSync(upload.fd) } catch { /* already closed */ }
    this.unlink(upload.path)
    this.emit(transferId, { phase: 'error', file: upload.remotePath, transferred: 0, total: upload.total, percent: 0, error: 'cancelled' })
    this.listeners.delete(transferId)
    return true
  }

  /** Download a remote file to staging, then serve it in chunks. */
  async beginDownload(alias: string, remotePath: string): Promise<{ transferId: string; name: string; size: number }> {
    if (this.engine.store.find(alias) === undefined) throw new Error(`alias '${alias}' not found — add it first`)
    mkdirSync(this.staging, { recursive: true, mode: 0o700 })
    const id = randomBytes(8).toString('hex')
    const path = join(this.staging, `download-${id}`)
    try {
      const outcome = await this.engine.download(alias, remotePath, path)
      const size = outcome.bytes
      if (size > MAX_TRANSFER_BYTES) throw new Error('transfer is larger than the 4 GiB limit')
      const fd = openSync(path, 'r')
      const timer = setTimeout(() => { this.endDownload(id) }, TRANSFER_TTL_MS)
      ;(timer as unknown as { unref?: () => void }).unref?.()
      this.downloads.set(id, { id, alias, remotePath, path, fd, size, name: basename(remotePath), timer })
      this.emit(id, { phase: 'done', file: remotePath, transferred: size, total: size, percent: 100 })
      return { transferId: id, name: basename(remotePath), size }
    } catch (error) {
      this.unlink(path)
      throw error
    }
  }

  /** Read one download chunk. */
  readDownloadChunk(transferId: string, offset: number, length: number): Uint8Array {
    const download = this.downloads.get(transferId)
    if (download === undefined) throw new Error(`transfer '${transferId}' not found`)
    const start = Math.max(0, Math.min(offset, download.size))
    const count = Math.max(0, Math.min(length, download.size - start, CHUNK_SIZE))
    const buffer = new Uint8Array(count)
    if (count > 0) readSync(download.fd, buffer, 0, count, start)
    return buffer
  }

  /** End a download and remove its staging file. */
  endDownload(transferId: string): boolean {
    const download = this.downloads.get(transferId)
    if (download === undefined) return false
    this.downloads.delete(transferId)
    if (download.timer !== undefined) clearTimeout(download.timer)
    try { closeSync(download.fd) } catch { /* already closed */ }
    this.unlink(download.path)
    this.listeners.delete(transferId)
    return true
  }

  /** Abort every in-flight transfer (plugin stop). */
  dispose(): void {
    for (const id of [...this.uploads.keys()]) this.abortUpload(id)
    for (const id of [...this.downloads.keys()]) this.endDownload(id)
    this.listeners.clear()
  }

  private progress(upload: UploadRecord, transferred: number, total: number): void {
    const now = Date.now()
    if (now - upload.lastEmit < 100 && transferred < total) return
    upload.lastEmit = now
    const elapsed = Math.max(1, now - upload.startedAt) / 1000
    this.emit(upload.id, {
      phase: 'transferring',
      file: upload.remotePath,
      transferred,
      total,
      percent: total > 0 ? Math.round((transferred / total) * 1000) / 10 : 0,
      speedBps: Math.round(transferred / elapsed),
    })
  }

  private emit(transferId: string, event: TransferProgressEvent): void {
    for (const listener of this.listeners.get(transferId) ?? []) {
      try { listener(event) } catch { /* listener failure is not a transfer failure */ }
    }
  }

  private unlink(path: string): void {
    try { if (existsSync(path)) unlinkSync(path) } catch { /* best effort */ }
  }
}
