/**
 * Web-only file download. Every export is gated on web, and native callers use
 * the clipboard fallback in Logs.tsx. No DOM global is referenced outside this
 * module.
 */

import { copyText } from '@getpaseo/plugin/client/ui'
import { Platform } from 'react-native'

export async function saveTextFile(filename: string, text: string): Promise<'downloaded' | 'copied'> {
  if (Platform.OS !== 'web') {
    await copyText(text)
    return 'copied'
  }
  const scope = globalThis as unknown as {
    document?: {
      createElement(tag: string): { href: string; download: string; click(): void }
    }
    URL?: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void }
    Blob?: new (parts: string[], options: { type: string }) => unknown
  }
  if (scope.document === undefined || scope.URL === undefined || scope.Blob === undefined) {
    await copyText(text)
    return 'copied'
  }
  const blob = new scope.Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = scope.URL.createObjectURL(blob)
  const anchor = scope.document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  scope.URL.revokeObjectURL(url)
  return 'downloaded'
}
