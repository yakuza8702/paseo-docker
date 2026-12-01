/**
 * Transfer tab: daemon-local paths on every platform, plus device files on
 * web. Paseo's public client SDK has no document picker, so iOS/Android use
 * daemon-local paths only; that distinction is shown in the UI.
 */

import { ScrollView } from '@getpaseo/plugin/client/ui'
import type { PluginTheme } from '@getpaseo/plugin'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Text, View } from 'react-native'
import { CHUNK_SIZE, encodeChunkFrame } from '../../shared/chunks'
import type { RemoteDirEntry } from '../../shared/protocol'
import type { SshApi } from '../api'
import { errorMessage, formatBytes, joinRemotePath, parentOf } from '../api'
import { Banner, Button, Card, Empty, KeyValue, ProgressBar, Row, SectionTitle, SelectField, TextField, ToggleRow } from '../components/ui'
import { isWeb, makeBlob, pickFiles, saveBlob } from '../web'

type Mode = 'daemon' | 'device'

interface Progress {
  label: string
  percent: number
  transferred: number
  total: number
}

export function TransferTab({ theme, api }: { theme: PluginTheme; api: SshApi }) {
  const hostsQuery = useQuery({ queryKey: ['ssh-hosts', ''], queryFn: () => api.listHosts({}) })
  const [mode, setMode] = useState<Mode>('daemon')
  const [alias, setAlias] = useState('')
  const [remotePath, setRemotePath] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [directoryUpload, setDirectoryUpload] = useState(false)
  const [browseOpen, setBrowseOpen] = useState(false)
  const [browseDir, setBrowseDir] = useState('/')
  const [entries, setEntries] = useState<RemoteDirEntry[]>([])
  const [browsing, setBrowsing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const hosts = hostsQuery.data?.hosts ?? []
  const selectedAlias = alias === '' ? hosts[0]?.alias ?? '' : alias

  const loadDir = async (path: string): Promise<void> => {
    if (selectedAlias === '') return
    setBrowsing(true)
    try {
      const result = await api.ls({ alias: selectedAlias, path })
      setEntries([...result.entries].sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
        return a.name.localeCompare(b.name)
      }))
      setBrowseDir(path)
      setError(null)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBrowsing(false)
    }
  }

  const openBrowse = (): void => {
    if (selectedAlias === '') return
    setBrowseOpen(true)
    void loadDir(remotePath.trim() === '' ? '/' : remotePath.trim())
  }

  const uploadDaemon = async (): Promise<void> => {
    if (selectedAlias === '' || localPath.trim() === '' || remotePath.trim() === '') return
    setBusy(true); setError(null); setStatus(null); setProgress({ label: 'Uploading from daemon…', percent: 0, transferred: 0, total: 0 })
    try {
      const result = await api.uploadDaemon({ alias: selectedAlias, localPath: localPath.trim(), remotePath: remotePath.trim(), recursive: directoryUpload })
      setStatus(`Uploaded ${result.files} file(s), ${formatBytes(result.bytes)}.`)
      setProgress({ label: 'Done', percent: 100, transferred: result.bytes, total: result.bytes })
    } catch (cause) {
      setError(errorMessage(cause))
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }

  const downloadDaemon = async (): Promise<void> => {
    if (selectedAlias === '' || localPath.trim() === '' || remotePath.trim() === '') return
    setBusy(true); setError(null); setStatus(null); setProgress({ label: 'Downloading to daemon…', percent: 0, transferred: 0, total: 0 })
    try {
      const result = await api.downloadDaemon({ alias: selectedAlias, remotePath: remotePath.trim(), localPath: localPath.trim() })
      setStatus(`Downloaded ${formatBytes(result.bytes)} to the daemon.`)
      setProgress({ label: 'Done', percent: 100, transferred: result.bytes, total: result.bytes })
    } catch (cause) {
      setError(errorMessage(cause))
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }

  const uploadDevice = async (directory: boolean): Promise<void> => {
    if (selectedAlias === '' || remotePath.trim() === '') return
    const files = await pickFiles(directory)
    if (files.length === 0) return
    setBusy(true); setError(null); setStatus(null)
    const total = files.reduce((sum, file) => sum + file.size, 0)
    let done = 0
    try {
      for (const file of files) {
        const relative = directory ? (file.webkitRelativePath || file.name) : file.name
        const destination = directory
          ? joinRemotePath(remotePath.trim(), relative)
          : files.length === 1
            ? remotePath.trim()
            : joinRemotePath(remotePath.trim(), file.name)
        const begin = await api.uploadBegin({ alias: selectedAlias, remotePath: destination, name: file.name, totalBytes: file.size })
        try {
          for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
            const end = Math.min(file.size, offset + CHUNK_SIZE)
            const buffer = await file.slice(offset, end).arrayBuffer()
            const data = new Uint8Array(buffer)
            await api.uploadChunk(encodeChunkFrame(begin.transferId, offset, data))
            const transferred = done + end
            setProgress({ label: `Uploading ${file.name}`, percent: total > 0 ? Math.round((transferred / total) * 1000) / 10 : 0, transferred, total })
          }
          const committed = await api.uploadCommit({ transferId: begin.transferId })
          done += committed.bytes
        } catch (cause) {
          await api.uploadAbort({ transferId: begin.transferId }).catch(() => undefined)
          throw cause
        }
      }
      setStatus(`Uploaded ${files.length} file(s), ${formatBytes(done)}.`)
      setProgress({ label: 'Done', percent: 100, transferred: done, total: done })
    } catch (cause) {
      setError(errorMessage(cause))
      setProgress(null)
    } finally {
      setBusy(false)
    }
  }

  const downloadDevice = async (): Promise<void> => {
    if (selectedAlias === '' || remotePath.trim() === '') return
    setBusy(true); setError(null); setStatus(null); setProgress({ label: 'Downloading…', percent: 0, transferred: 0, total: 0 })
    let transferId: string | undefined
    try {
      const begin = await api.downloadBegin({ alias: selectedAlias, remotePath: remotePath.trim() })
      transferId = begin.transferId
      const chunks: Uint8Array[] = []
      let offset = 0
      while (offset < begin.size) {
        const bytes = await api.downloadChunk({ transferId: begin.transferId, offset, length: CHUNK_SIZE })
        if (bytes.byteLength === 0) break
        chunks.push(bytes)
        offset += bytes.byteLength
        setProgress({ label: `Downloading ${begin.name}`, percent: begin.size > 0 ? Math.round((offset / begin.size) * 1000) / 10 : 0, transferred: offset, total: begin.size })
      }
      const blob = makeBlob(chunks)
      if (blob === undefined) throw new Error('This client cannot build a browser download.')
      saveBlob(blob, begin.name)
      setStatus(`Downloaded ${formatBytes(offset)}.`)
      setProgress({ label: 'Done', percent: 100, transferred: offset, total: offset })
    } catch (cause) {
      setError(errorMessage(cause))
      setProgress(null)
    } finally {
      if (transferId !== undefined) await api.downloadEnd({ transferId }).catch(() => undefined)
      setBusy(false)
    }
  }

  const ready = selectedAlias !== '' && remotePath.trim() !== '' && !busy

  return (
    <ScrollView contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
      <Row gap={6}>
        <Button theme={theme} compact title="Daemon path" variant={mode === 'daemon' ? 'primary' : 'ghost'} onPress={() => setMode('daemon')} />
        <Button theme={theme} compact title="This device (web)" variant={mode === 'device' ? 'primary' : 'ghost'} onPress={() => setMode('device')} />
      </Row>
      {mode === 'device' && !isWeb && (
        <Banner theme={theme} tone="info">
          Device files are not available on iOS/Android through the public Paseo plugin SDK. Use daemon-local paths on this device, or open the web app to pick a device file.
        </Banner>
      )}
      <Row gap={8}>
        <SelectField theme={theme} label="Host" value={selectedAlias} options={hosts.map(host => ({ label: `${host.alias} (${host.host})`, value: host.alias }))} onChange={setAlias} placeholder="Select host" disabled={hosts.length === 0} />
        <TextField theme={theme} label="Remote path" value={remotePath} onChangeText={setRemotePath} placeholder="/tmp/app.tar.gz" hint="Remote paths must be absolute." />
      </Row>
      <Row gap={6}>
        <Button theme={theme} title="Browse remote" onPress={openBrowse} disabled={selectedAlias === ''} />
      </Row>

      {mode === 'daemon' ? (
        <Card theme={theme}>
          <SectionTitle theme={theme}>Daemon-local paths</SectionTitle>
          <TextField theme={theme} label="Daemon path" value={localPath} onChangeText={setLocalPath} placeholder="/home/paseo/workspace/file.tar.gz" hint="A path on the Paseo daemon machine, not on this client device." />
          <ToggleRow theme={theme} label="Upload a directory (recursive)" value={directoryUpload} onValueChange={setDirectoryUpload} />
          <Row gap={6}>
            <Button theme={theme} title="Upload from daemon" variant="primary" onPress={() => { void uploadDaemon() }} disabled={!ready || localPath.trim() === ''} />
            <Button theme={theme} title="Download to daemon" onPress={() => { void downloadDaemon() }} disabled={!ready || localPath.trim() === ''} />
          </Row>
        </Card>
      ) : (
        <Card theme={theme}>
          <SectionTitle theme={theme}>This device</SectionTitle>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {isWeb
              ? 'Files are read by this browser and sent in 4 MiB chunks. Large uploads stay below the phone/web transport limit.'
              : 'This platform has no public device file picker. Switch to Daemon path.'}
          </Text>
          <Row gap={6}>
            <Button theme={theme} title="Choose files" variant="primary" onPress={() => { void uploadDevice(false) }} disabled={!isWeb || !ready} />
            <Button theme={theme} title="Choose folder" onPress={() => { void uploadDevice(true) }} disabled={!isWeb || !ready} />
            <Button theme={theme} title="Download to device" onPress={() => { void downloadDevice() }} disabled={!isWeb || !ready} />
          </Row>
        </Card>
      )}

      {progress !== null && (
        <Card theme={theme}>
          <Row gap={8}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>{progress.label}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{Math.round(progress.percent)}%</Text>
            {progress.total > 0 && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{formatBytes(progress.transferred)} / {formatBytes(progress.total)}</Text>}
          </Row>
          <ProgressBar theme={theme} percent={progress.percent} />
        </Card>
      )}
      {status !== null && <Banner theme={theme} tone="ok">{status}</Banner>}
      {error !== null && <Banner theme={theme} tone="error">{error}</Banner>}

      {browseOpen && (
        <Card theme={theme}>
          <Row gap={8}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>{browseDir}</Text>
            <Button theme={theme} compact title="Refresh" onPress={() => { void loadDir(browseDir) }} disabled={browsing} />
            <Button theme={theme} compact title="Close" onPress={() => setBrowseOpen(false)} />
          </Row>
          {browseDir !== '/' && <Button theme={theme} compact title="↑ Parent directory" onPress={() => { void loadDir(parentOf(browseDir)) }} />}
          {entries.length === 0 && !browsing && <Empty theme={theme}>Empty directory.</Empty>}
          {entries.map(entry => (
            <Row key={entry.name} gap={8}>
              <Button
                theme={theme}
                compact
                title={`${entry.type === 'dir' ? '📁' : '📄'} ${entry.name}`}
                onPress={() => {
                  if (entry.type === 'dir') void loadDir(joinRemotePath(browseDir, entry.name))
                  else setRemotePath(joinRemotePath(browseDir, entry.name))
                }}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{entry.type === 'file' ? formatBytes(entry.size) : entry.type}</Text>
            </Row>
          ))}
        </Card>
      )}
      <KeyValue theme={theme} name="Rule">Daemon paths are on the Paseo machine. Remote paths are on the SSH host. Device files exist only on this client and are web-only.</KeyValue>
    </ScrollView>
  )
}
