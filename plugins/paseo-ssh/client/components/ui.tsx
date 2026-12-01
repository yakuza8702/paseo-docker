/** Small cross-platform UI kit shared by the SSH tabs. */

import { Modal, ScrollView, TextInput } from '@getpaseo/plugin/client/ui'
import { useState, type ReactNode } from 'react'
import { ActivityIndicator, Pressable, Text, View } from 'react-native'
import type { PluginTheme } from '@getpaseo/plugin'

export interface SurfaceProps {
  theme: PluginTheme
  compact: boolean
}

export function Screen({ theme, compact, children }: SurfaceProps & { children: ReactNode }) {
  return <View style={{ flex: 1, backgroundColor: theme.colors.surface0, padding: compact ? 12 : 20, gap: compact ? 10 : 14 }}>{children}</View>
}

export function Row({ children, gap = 8, wrap = true }: { children: ReactNode; gap?: number; wrap?: boolean }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: wrap ? 'wrap' : 'nowrap', gap }}>{children}</View>
}

export function Label({ theme, children }: { theme: PluginTheme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: '600' }}>{children}</Text>
}

export function Body({ theme, children, muted = false, numberOfLines }: { theme: PluginTheme; children: ReactNode; muted?: boolean; numberOfLines?: number }) {
  return <Text numberOfLines={numberOfLines} style={{ color: muted ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 13 }}>{children}</Text>
}

export function Card({ theme, children, style }: { theme: PluginTheme; children: ReactNode; style?: object }) {
  return <View style={{ backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, padding: 12, gap: 8, ...style }}>{children}</View>
}

export function SectionTitle({ theme, children }: { theme: PluginTheme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: '700' }}>{children}</Text>
}

type ButtonVariant = 'primary' | 'ghost' | 'danger' | 'subtle'

export function Button({
  theme,
  title,
  onPress,
  disabled = false,
  variant = 'ghost',
  compact = false,
}: {
  theme: PluginTheme
  title: string
  onPress: () => void
  disabled?: boolean
  variant?: ButtonVariant
  compact?: boolean
}) {
  const background = variant === 'primary'
    ? theme.colors.accent
    : variant === 'danger'
      ? 'transparent'
      : variant === 'subtle'
        ? theme.colors.surface2
        : 'transparent'
  const border = variant === 'ghost' || variant === 'danger' ? theme.colors.border : background
  const color = variant === 'primary'
    ? theme.colors.accentForeground
    : variant === 'danger'
      ? theme.colors.statusDanger
      : theme.colors.foreground
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        opacity: disabled ? 0.45 : 1,
        backgroundColor: background,
        borderColor: border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: compact ? 8 : 12,
        paddingVertical: compact ? 5 : 7,
        maxWidth: '100%',
      }}
    >
      <Text numberOfLines={1} style={{ color, fontSize: compact ? 12 : 13, fontWeight: '600', flexShrink: 1 }}>{title}</Text>
    </Pressable>
  )
}

export type BadgeTone = 'muted' | 'success' | 'warning' | 'danger' | 'info' | 'accent'

export function Badge({ theme, label, tone = 'muted' }: { theme: PluginTheme; label: string; tone?: BadgeTone }) {
  const color = tone === 'success'
    ? theme.colors.statusSuccess
    : tone === 'warning'
      ? theme.colors.statusWarning
      : tone === 'danger'
        ? theme.colors.statusDanger
        : tone === 'accent'
          ? theme.colors.accent
          : theme.colors.foregroundMuted
  return (
    <View style={{ borderColor: color, borderWidth: 1, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 1 }}>
      <Text style={{ color, fontSize: 11, fontWeight: '600' }}>{label}</Text>
    </View>
  )
}

export function Banner({ theme, tone, children }: { theme: PluginTheme; tone: 'ok' | 'error' | 'info'; children: ReactNode }) {
  const color = tone === 'ok' ? theme.colors.statusSuccess : tone === 'error' ? theme.colors.statusDanger : theme.colors.accent
  return (
    <View style={{ borderColor: color, borderWidth: 1, borderRadius: 8, padding: 10, backgroundColor: theme.colors.surface1 }}>
      <Text style={{ color, fontSize: 12 }}>{children}</Text>
    </View>
  )
}

export function Loading({ theme, label = 'Loading…' }: { theme: PluginTheme; label?: string }) {
  return (
    <Row gap={8}>
      <ActivityIndicator color={theme.colors.accent} />
      <Body theme={theme} muted>{label}</Body>
    </Row>
  )
}

export function Empty({ theme, children }: { theme: PluginTheme; children: ReactNode }) {
  return <View style={{ paddingVertical: 18 }}><Body theme={theme} muted>{children}</Body></View>
}

export function TextField({
  theme,
  label,
  value,
  onChangeText,
  placeholder,
  secureTextEntry = false,
  keyboardType = 'default',
  multiline = false,
  editable = true,
  hint,
  autoCapitalize = 'none',
}: {
  theme: PluginTheme
  label: string
  value: string
  onChangeText: (text: string) => void
  placeholder?: string
  secureTextEntry?: boolean
  keyboardType?: 'default' | 'number-pad' | 'url'
  multiline?: boolean
  editable?: boolean
  hint?: string
  autoCapitalize?: 'none' | 'sentences'
}) {
  return (
    <View style={{ gap: 4, flexGrow: 1, flexBasis: 180 }}>
      <Label theme={theme}>{label}</Label>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        secureTextEntry={secureTextEntry}
        keyboardType={keyboardType}
        multiline={multiline}
        editable={editable}
        autoCapitalize={autoCapitalize}
        autoCorrect={false}
        style={{
          color: theme.colors.foreground,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: 13,
          minHeight: multiline ? 90 : undefined,
          textAlignVertical: multiline ? 'top' : 'center',
        }}
      />
      {hint !== undefined && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>}
    </View>
  )
}

export interface SelectOption {
  label: string
  value: string
}

export function SelectField({
  theme,
  label,
  value,
  options,
  onChange,
  placeholder = 'Select…',
  disabled = false,
}: {
  theme: PluginTheme
  label: string
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const selected = options.find(option => option.value === value)
  return (
    <View style={{ gap: 4, flexGrow: 1, flexBasis: 180 }}>
      <Label theme={theme}>{label}</Label>
      <Pressable
        accessibilityRole="button"
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={{
          opacity: disabled ? 0.45 : 1,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
        }}
      >
        <Text numberOfLines={1} style={{ color: selected === undefined ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 13 }}>
          {selected?.label ?? placeholder}
        </Text>
      </Pressable>
      <Modal open={open} onOpenChange={setOpen} title={label}>
        <Modal.Content>
          <ScrollView>
            {options.length === 0 && <Empty theme={theme}>No options.</Empty>}
            {options.map(option => (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                onPress={() => { onChange(option.value); setOpen(false) }}
                style={{ paddingVertical: 12, borderBottomColor: theme.colors.border, borderBottomWidth: 1 }}
              >
                <Text style={{ color: option.value === value ? theme.colors.accent : theme.colors.foreground, fontSize: 14 }}>{option.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </Modal.Content>
      </Modal>
    </View>
  )
}

export function ToggleRow({
  theme,
  label,
  value,
  onValueChange,
  hint,
  disabled = false,
}: {
  theme: PluginTheme
  label: string
  value: boolean
  onValueChange: (value: boolean) => void
  hint?: string
  disabled?: boolean
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 10, opacity: disabled ? 0.45 : 1, paddingVertical: 4 }}
    >
      <View style={{ width: 38, height: 22, borderRadius: 11, backgroundColor: value ? theme.colors.accent : theme.colors.surface2, borderColor: theme.colors.border, borderWidth: 1, padding: 2 }}>
        <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: value ? theme.colors.accentForeground : theme.colors.foregroundMuted, alignSelf: value ? 'flex-end' : 'flex-start' }} />
      </View>
      <View style={{ flexShrink: 1 }}>
        <Body theme={theme}>{label}</Body>
        {hint !== undefined && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>}
      </View>
    </Pressable>
  )
}

export function ConfirmModal({
  theme,
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  onConfirm,
  onCancel,
}: {
  theme: PluginTheme
  open: boolean
  title: string
  message: string
  confirmLabel?: string
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Modal open={open} onOpenChange={value => { if (!value) onCancel() }} title={title}>
      <Modal.Content>
        <View style={{ gap: 16 }}>
          <Body theme={theme}>{message}</Body>
          <Row>
            <Button theme={theme} title="Cancel" onPress={onCancel} />
            <Button theme={theme} title={confirmLabel} variant="danger" onPress={onConfirm} />
          </Row>
        </View>
      </Modal.Content>
    </Modal>
  )
}

export function ProgressBar({ theme, percent }: { theme: PluginTheme; percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent))
  return (
    <View style={{ height: 8, borderRadius: 4, backgroundColor: theme.colors.surface2, overflow: 'hidden' }}>
      <View style={{ height: 8, width: `${clamped}%`, backgroundColor: theme.colors.accent }} />
    </View>
  )
}

export function KeyValue({ theme, name, children }: { theme: PluginTheme; name: string; children: ReactNode }) {
  return (
    <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, minWidth: 72 }}>{name}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1 }}>{children}</Text>
    </View>
  )
}
