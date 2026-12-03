/** Small cross-platform design system for the Docker surfaces. */

import { Icon, Modal, ScrollView as PaseoScrollView, TextInput as PaseoTextInput, useToast } from '@getpaseo/plugin/client/ui'
export { Icon, Modal }
import type { ReactNode } from 'react'
import { ActivityIndicator, Pressable, Text, View } from 'react-native'

import { DockerDialog } from './dialogs'

export interface Theme {
  colors: {
    surface0: string
    surface1: string
    surface2: string
    border: string
    foreground: string
    foregroundMuted: string
    accent: string
    accentForeground: string
    statusSuccess: string
    statusWarning: string
    statusDanger: string
  }
}

type PluginTheme = Theme

export type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'info'

export function toneColor(theme: PluginTheme, tone: Tone): string {
  switch (tone) {
    case 'good': return theme.colors.statusSuccess
    case 'warn': return theme.colors.statusWarning
    case 'bad': return theme.colors.statusDanger
    case 'info': return theme.colors.accent
    default: return theme.colors.foregroundMuted
  }
}

export function Panel({ theme, children, compact }: { theme: PluginTheme; children: ReactNode; compact: boolean }) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0, padding: compact ? 12 : 18 }}>
      {children}
    </View>
  )
}

export function PageScroll({ theme, children }: { theme: PluginTheme; children: ReactNode }) {
  return (
    <PaseoScrollView style={{ flex: 1 }} contentContainerStyle={{ gap: 12, paddingBottom: 32 }}>
      {children}
    </PaseoScrollView>
  )
}

export function Card({ theme, children, style }: { theme: PluginTheme; children: ReactNode; style?: object }) {
  return (
    <View style={[{ borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, borderRadius: 10, padding: 12, gap: 8 }, style]}>
      {children}
    </View>
  )
}

export function Row({ children, gap = 8, wrap = false, align = 'center', style }: { children: ReactNode; gap?: number; wrap?: boolean; align?: 'center' | 'flex-start' | 'flex-end'; style?: object }) {
  return <View style={[{ flexDirection: 'row', alignItems: align, flexWrap: wrap ? 'wrap' : 'nowrap', gap }, style]}>{children}</View>
}

export function Label({ theme, children }: { theme: PluginTheme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: '600' }}>{children}</Text>
}

export function Body({ theme, children, muted = false, mono = false, numberOfLines }: { theme: PluginTheme; children: ReactNode; muted?: boolean; mono?: boolean; numberOfLines?: number }) {
  return (
    <Text
      selectable
      numberOfLines={numberOfLines}
      style={{ color: muted ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 13, fontFamily: mono ? 'monospace' : undefined }}
    >
      {children}
    </Text>
  )
}

export function Field({ theme, name, value, mono = false }: { theme: PluginTheme; name: string; value: string; mono?: boolean }) {
  return (
    <View style={{ flexDirection: 'row', gap: 8 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, minWidth: 92 }}>{name}</Text>
      <Text selectable numberOfLines={3} style={{ color: theme.colors.foreground, fontSize: 12, flex: 1, fontFamily: mono ? 'monospace' : undefined }}>{value === '' ? '—' : value}</Text>
    </View>
  )
}

export function Badge({ theme, text, tone = 'neutral' }: { theme: PluginTheme; text: string; tone?: Tone }) {
  const color = toneColor(theme, tone)
  return (
    <View accessible accessibilityRole="text" accessibilityLabel={text} style={{ borderWidth: 1, borderColor: color, borderRadius: 999, paddingHorizontal: 8, paddingVertical: 2, alignSelf: 'flex-start' }}>
      <Text style={{ color, fontSize: 11, fontWeight: '600' }}>{text}</Text>
    </View>
  )
}

function iconName(name: string): string {
  if (name.includes('-')) {
    return name.split('-').map(part => part === '' ? '' : part[0]!.toUpperCase() + part.slice(1)).join('')
  }
  return name
}

export function Btn({ theme, label, onPress, variant = 'secondary', disabled = false, icon, compact = false }: {
  theme: PluginTheme
  label: string
  onPress(): void
  variant?: 'primary' | 'secondary' | 'danger'
  disabled?: boolean
  icon?: string
  compact?: boolean
}) {
  const background = variant === 'primary' ? theme.colors.accent : variant === 'danger' ? 'transparent' : theme.colors.surface2
  const color = variant === 'primary' ? theme.colors.accentForeground : variant === 'danger' ? theme.colors.statusDanger : theme.colors.foreground
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        opacity: disabled ? 0.4 : pressed ? 0.75 : 1,
        backgroundColor: background,
        borderWidth: variant === 'danger' ? 1 : 0,
        borderColor: theme.colors.statusDanger,
        borderRadius: 8,
        paddingHorizontal: compact ? 8 : 12,
        paddingVertical: compact ? 5 : 8,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
      })}
    >
      {icon === undefined ? null : <Icon name={iconName(icon)} size={14} color={color} />}
      <Text style={{ color, fontSize: compact ? 10.5 : 13, fontWeight: '600' }}>{label}</Text>
    </Pressable>
  )
}

export function IconBtn({ theme, icon, label, onPress, disabled = false, danger = false }: {
  theme: PluginTheme
  icon: string
  label: string
  onPress(): void
  disabled?: boolean
  danger?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        opacity: disabled ? 0.35 : pressed ? 0.7 : 1,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        borderRadius: 8,
        padding: 6,
      })}
    >
      <Icon name={iconName(icon)} size={16} color={danger ? theme.colors.statusDanger : theme.colors.foreground} />
    </Pressable>
  )
}

export function Input({ theme, value, onChangeText, placeholder, secure = false, flex = 1 }: {
  theme: PluginTheme
  value: string
  onChangeText(text: string): void
  placeholder?: string
  secure?: boolean
  flex?: number
}) {
  return (
    <PaseoTextInput
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      secureTextEntry={secure}
      autoCapitalize="none"
      autoCorrect={false}
      style={{
        flex,
        minWidth: flex > 0 ? 100 : 0,
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 7,
        fontSize: 13,
      }}
    />
  )
}

export function Select<T extends string>({ theme, value, options, onChange }: {
  theme: PluginTheme
  value: T
  options: readonly { value: T; label: string }[]
  onChange(value: T): void
}) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
      {options.map(option => (
        <Pressable
          key={option.value}
          accessibilityRole="button"
          onPress={() => onChange(option.value)}
          style={{
            borderWidth: 1,
            borderColor: option.value === value ? theme.colors.accent : theme.colors.border,
            backgroundColor: option.value === value ? theme.colors.accent : theme.colors.surface2,
            borderRadius: 999,
            paddingHorizontal: 10,
            paddingVertical: 4,
          }}
        >
          <Text style={{ color: option.value === value ? theme.colors.accentForeground : theme.colors.foreground, fontSize: 12 }}>{option.label}</Text>
        </Pressable>
      ))}
    </View>
  )
}

export function Banner({ theme, children, tone = 'info', title }: { theme: PluginTheme; children: ReactNode; tone?: Tone; title?: string }) {
  const color = toneColor(theme, tone)
  return (
    <View style={{ borderWidth: 1, borderColor: color, backgroundColor: theme.colors.surface1, borderRadius: 8, padding: 10, gap: 4 }}>
      {title === undefined ? null : <Text style={{ color, fontWeight: '700', fontSize: 12 }}>{title}</Text>}
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{children}</Text>
    </View>
  )
}

export function Empty({ theme, text, action }: { theme: PluginTheme; text: string; action?: ReactNode }) {
  return (
    <View style={{ alignItems: 'center', gap: 10, paddingVertical: 32 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: 'center' }}>{text}</Text>
      {action}
    </View>
  )
}

export function Spinner({ theme }: { theme: PluginTheme }) {
  return <ActivityIndicator color={theme.colors.accent} />
}

export function Checkbox({ theme, checked, label, onPress, disabled = false }: {
  theme: PluginTheme
  checked: boolean
  label: string
  onPress(): void
  disabled?: boolean
}) {
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress} style={{ maxWidth: '100%', minWidth: 0, flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: 6, opacity: disabled ? 0.4 : 1 }}>
      <View style={{ width: 15, height: 15, flexShrink: 0, borderRadius: 3, borderWidth: 1, borderColor: checked ? theme.colors.accent : theme.colors.foregroundMuted, backgroundColor: checked ? theme.colors.accent : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
        {checked ? <Icon name="Check" size={11} color={theme.colors.accentForeground} /> : null}
      </View>
      <Text style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: 12 }}>{label}</Text>
    </Pressable>
  )
}

export function TabBar<T extends string>({ theme, value, options, onChange, compact = false, joined = false }: {
  theme: PluginTheme
  value: T
  options: readonly { value: T; label: string }[]
  onChange(value: T): void
  compact?: boolean
  joined?: boolean
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: compact ? 'nowrap' : 'wrap', gap: joined ? 0 : 3, flexShrink: 1, borderWidth: joined ? 1 : 0, borderColor: theme.colors.border, borderRadius: joined ? 8 : 0, overflow: joined ? 'hidden' : 'visible' }}>
      {options.map(option => (
        <Pressable key={option.value} accessibilityRole="tab" accessibilityState={{ selected: option.value === value }} onPress={() => onChange(option.value)} style={{ paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, backgroundColor: option.value === value ? theme.colors.surface2 : 'transparent', borderWidth: 1, borderColor: option.value === value ? theme.colors.border : 'transparent' }}>
          <Text style={{ color: option.value === value ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 13, fontWeight: option.value === value ? '600' : '500' }}>{option.label}</Text>
        </Pressable>
      ))}
    </View>
  )
}

export function ConfirmDialog({ theme, open, title, message, confirmLabel, busy = false, onCancel, onConfirm }: {
  theme: PluginTheme
  open: boolean
  title: string
  message: string
  confirmLabel: string
  busy?: boolean
  onCancel(): void
  onConfirm(): void
}) {
  if (!open) return null
  return (
    <DockerDialog theme={theme} open title={title} onClose={onCancel}>
      <View style={{ gap: 14 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{message}</Text>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 8 }}>
          <Btn theme={theme} label="Cancel" onPress={onCancel} disabled={busy} />
          <Btn theme={theme} label={confirmLabel} variant="danger" onPress={onConfirm} disabled={busy} />
        </View>
      </View>
    </DockerDialog>
  )
}

export function useDockerToast() {
  return useToast()
}
