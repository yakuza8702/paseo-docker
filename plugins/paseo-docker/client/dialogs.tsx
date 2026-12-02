/** One dialog implementation for floating and docked Docker surfaces. */

import { Icon, Modal as HostModal, ScrollView as PaseoScrollView } from '@getpaseo/plugin/client/ui'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { Pressable, Text, View } from 'react-native'

import type { Theme } from './ui'

export interface DockerDialogController {
  /** Close the topmost floating dialog. Returns false when none is open. */
  closeTop(): boolean
  hasDialog(): boolean
}

interface DialogLayerValue {
  floating: boolean
  push(close: () => void): () => void
  hasDialog: boolean
}

const DialogLayerContext = createContext<DialogLayerValue | null>(null)

/**
 * Keeps the floating dialog stack above the RN Modal body. The carrier's
 * `onRequestClose` asks this layer first, so Escape/back close one dialog at a
 * time instead of the whole Docker window.
 */
export function DockerDialogProvider({ floating, controllerRef, children }: {
  floating: boolean
  controllerRef?: MutableRefObject<DockerDialogController | null>
  children: ReactNode
}) {
  const stackRef = useRef<{ id: number; close: () => void }[]>([])
  const nextId = useRef(1)
  const [count, setCount] = useState(0)

  const push = useCallback((close: () => void) => {
    const id = nextId.current
    nextId.current += 1
    stackRef.current = [...stackRef.current, { id, close }]
    setCount(stackRef.current.length)
    return () => {
      const next = stackRef.current.filter(entry => entry.id !== id)
      if (next.length === stackRef.current.length) return
      stackRef.current = next
      setCount(next.length)
    }
  }, [])

  const controller = useMemo<DockerDialogController>(() => ({
    closeTop: () => {
      const top = stackRef.current[stackRef.current.length - 1]
      if (top === undefined) return false
      top.close()
      return true
    },
    hasDialog: () => stackRef.current.length > 0,
  }), [])

  useEffect(() => {
    if (controllerRef === undefined) return
    controllerRef.current = controller
    return () => {
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [controller, controllerRef])

  const value = useMemo(() => ({ floating, push, hasDialog: count > 0 }), [floating, push, count])
  return <DialogLayerContext.Provider value={value}>{children}</DialogLayerContext.Provider>
}

export function useDockerDialogLayer(): DialogLayerValue | null {
  return useContext(DialogLayerContext)
}

/**
 * Uses the host's sheet-aware Modal when docked or compact. Inside the public
 * RN Modal carrier it renders an in-frame overlay instead, because host modals
 * would portal below the RN portal (body z-index 9999 vs #overlay-root z-index 1).
 */
export function DockerDialog({ theme, open, title, onClose, children }: {
  theme: Theme
  open: boolean
  title: string
  onClose(): void
  children: ReactNode
}) {
  const layer = useDockerDialogLayer()
  const floating = layer?.floating === true
  const push = layer?.push
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useEffect(() => {
    if (!open || !floating || push === undefined) return
    return push(() => closeRef.current())
  }, [open, floating, push])

  if (!open) return null

  if (!floating) {
    return (
      <HostModal open onOpenChange={value => { if (!value) onClose() }} title={title}>
        <HostModal.Content>{children}</HostModal.Content>
      </HostModal>
    )
  }

  return (
    <View
      role="dialog"
      aria-modal
      accessibilityViewIsModal
      accessibilityLabel={title}
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 50,
        backgroundColor: 'rgba(0,0,0,0.55)',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Close ${title}`}
        onPress={onClose}
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}
      />
      <View
        style={{
          width: '100%',
          maxWidth: 480,
          maxHeight: '100%',
          overflow: 'hidden',
          borderWidth: 1,
          borderColor: theme.colors.border,
          borderRadius: 12,
          backgroundColor: theme.colors.surface0,
          padding: 14,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: '600', flex: 1, minWidth: 0 }}>{title}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel={`Close ${title}`} onPress={onClose} style={{ padding: 6, borderRadius: 8 }}>
            <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
        <PaseoScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 10 }}>
          {children}
        </PaseoScrollView>
      </View>
    </View>
  )
}
