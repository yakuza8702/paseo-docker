#!/usr/bin/env node
/**
 * English-only gate for the shipped plugin.
 *
 * Scans source and bundle-like text for Han characters and CJK punctuation,
 * both raw and after decoding \uXXXX / \xHH escapes. Comments count: this
 * plugin must contain no Chinese anywhere, not only in UI copy.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const skipped = new Set(['node_modules', '.git', '.selftest-build', '.build'])
const extensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.css', '.md'])

function walk(directory) {
  const files = []
  for (const entry of readdirSync(directory)) {
    if (skipped.has(entry)) continue
    const path = join(directory, entry)
    const stat = statSync(path)
    if (stat.isDirectory()) files.push(...walk(path))
    else if ([...extensions].some(extension => entry.endsWith(extension))) files.push(path)
  }
  return files
}

function decode(text) {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
}

const forbidden = /[\p{Script=Han}\u3000-\u303f\uff00-\uffef]/u
const failures = []

for (const file of walk(root)) {
  if (file.endsWith('check-english.mjs')) continue
  const text = readFileSync(file, 'utf8')
  for (const [label, value] of [['raw', text], ['decoded', decode(text)]]) {
    const match = forbidden.exec(value)
    if (match !== null) {
      const line = value.slice(0, match.index).split('\n').length
      failures.push(`${relative(root, file)}:${String(line)} (${label}) contains ${JSON.stringify(match[0])}`)
    }
  }
  if (/\.(ts|tsx|js|mjs|cjs)$/.test(file) && (/\bI18N_ZH\b/.test(text) || /['"]zh(?:-CN)?['"]/.test(text))) {
    failures.push(`${relative(root, file)} references a Chinese locale`)
  }
}

if (failures.length > 0) {
  console.error('English-only gate failed:')
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(`English-only gate passed: ${String(walk(root).length)} files, no Chinese characters or CJK punctuation.`)
