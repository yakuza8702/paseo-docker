/**
 * Web-only device file access.
 *
 * The public Paseo plugin SDK has no document picker, and plugin client code
 * must not touch DOM outside this module. On web we can still use the browser's
 * own file input and download anchor; on iOS/Android these functions return an
 * empty result and the Transfer tab uses daemon-local paths instead.
 *
 * DOM is reached through `globalThis` with local `any` types so this file
 * compiles without the DOM lib (the plugin tsconfig deliberately omits it).
 */

import { Platform } from 'react-native'

export const isWeb = Platform.OS === 'web'

/** A browser File, narrowed to what the transfer code needs. */
export interface ClientFile {
  name: string
  size: number
  webkitRelativePath?: string
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }
}

interface BrowserWindow {
  addEventListener?: (name: string, listener: () => void) => void
  removeEventListener?: (name: string, listener: () => void) => void
  setTimeout?: (fn: () => void, ms: number) => unknown
}

/** Pick one or more device files. Returns [] on native or on cancel. */
export async function pickFiles(directory = false): Promise<ClientFile[]> {
  if (!isWeb) return []
  const globals = globalThis as unknown as {
    document?: { createElement(name: string): any; body?: { appendChild(node: any): void } }
    window?: BrowserWindow
  }
  const doc = globals.document
  if (doc === undefined) return []
  const input = doc.createElement('input')
  input.type = 'file'
  input.multiple = true
  if (directory) input.webkitdirectory = true
  input.style.display = 'none'
  doc.body?.appendChild(input)
  return await new Promise<ClientFile[]>(resolve => {
    let settled = false
    const finish = (files: ClientFile[]): void => {
      if (settled) return
      settled = true
      input.remove?.()
      resolve(files)
    }
    input.onchange = () => {
      const list = input.files
      finish(list === undefined || list === null ? [] : Array.from(list) as ClientFile[])
    }
    input.oncancel = () => finish([])
    const win = globals.window
    if (win?.addEventListener !== undefined) {
      const onFocus = (): void => {
        win.removeEventListener?.('focus', onFocus)
        // A change event fires before focus on most browsers; give it a turn.
        const timer = win.setTimeout ?? ((fn: () => void) => setTimeout(fn, 250))
        timer(() => finish([]), 300)
      }
      win.addEventListener('focus', onFocus)
    }
    input.click()
  })
}

/** Save a Blob through the browser's download flow. No-op on native. */
export function saveBlob(blob: unknown, name: string): void {
  if (!isWeb) return
  const globals = globalThis as unknown as {
    document?: { createElement(name: string): any; body?: { appendChild(node: any): void } }
    URL?: { createObjectURL(value: unknown): string; revokeObjectURL(url: string): void }
  }
  const doc = globals.document
  const urlApi = globals.URL
  if (doc === undefined || urlApi === undefined) return
  const url = urlApi.createObjectURL(blob)
  const anchor = doc.createElement('a')
  anchor.href = url
  anchor.download = name
  anchor.style.display = 'none'
  doc.body?.appendChild(anchor)
  anchor.click()
  anchor.remove?.()
  setTimeout(() => { try { urlApi.revokeObjectURL(url) } catch { /* ignore */ } }, 10_000)
}

/** Build a Blob from chunks. Returns undefined on native. */
export function makeBlob(chunks: Uint8Array[]): unknown {
  if (!isWeb) return undefined
  const BlobCtor = (globalThis as unknown as { Blob?: new (parts: unknown[]) => unknown }).Blob
  if (BlobCtor === undefined) return undefined
  return new BlobCtor(chunks)
}
