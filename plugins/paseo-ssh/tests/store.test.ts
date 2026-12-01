import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostStore, normalizeAgentPath, normalizeProxyCommand, parseForwardAgentValue, validateAlias } from '../server/store'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'paseo-ssh-store-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('host store', () => {
  it('validates aliases and creates a host', () => {
    expect(validateAlias('web-1')).toBeUndefined()
    expect(validateAlias('-bad')).toContain('alias')
    const dir = tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    const host = store.create({
      alias: 'web-1',
      host: 'example.com',
      user: 'root',
      auth: { kind: 'key', keyPath: '~/.ssh/id_ed25519', passphrase: 'secret' },
      tags: [' prod ', ''],
    })
    expect(host.tags).toEqual(['prod'])
    expect(host.auth.keyPath).toBe(join(process.env.HOME ?? '', '.ssh/id_ed25519'))
    expect(store.list()).toHaveLength(1)
    expect(store.list('prod')).toHaveLength(1)
    expect(() => store.create({ alias: 'web-1', host: 'x', user: 'u', auth: { kind: 'password', password: 'p' } })).toThrow(/already exists/)
  })

  it('keeps a passphrase when the key path is unchanged and clears it when changed', () => {
    const dir = tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    store.create({ alias: 'a', host: 'h', user: 'u', auth: { kind: 'key', keyPath: '/k/one', passphrase: 'secret' } })
    store.update('a', { auth: { kind: 'key', keyPath: '/k/one' } })
    expect(store.find('a')?.auth.passphrase).toBe('secret')
    store.update('a', { auth: { kind: 'key', keyPath: '/k/two' } })
    expect(store.find('a')?.auth.passphrase).toBeUndefined()
  })

  it('rejects proxyCommand and proxyJump together', () => {
    const dir = tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    expect(() => store.create({
      alias: 'a',
      host: 'h',
      user: 'u',
      auth: { kind: 'password', password: 'p' },
      proxyCommand: 'ssh -W %h:%p bastion',
      proxyJump: ['bastion'],
    })).toThrow(/cannot be combined/)
  })

  it('renames a corrupt store aside instead of overwriting it', () => {
    const dir = tempDir()
    const path = join(dir, 'hosts.json')
    writeFileSync(path, '{not json')
    const store = new HostStore(path)
    expect(store.list()).toEqual([])
    const aside = readdirSync(dir).find(name => name.startsWith('hosts.json.corrupt-'))
    expect(aside).toBeDefined()
    expect(readFileSync(join(dir, aside!), 'utf8')).toBe('{not json')
  })
})

describe('managed keys', () => {
  it('creates, resolves, updates and deletes a key', () => {
    const dir = tempDir()
    const store = new HostStore(join(dir, 'hosts.json'))
    const key = store.createKey({ name: 'deploy', path: '~/.ssh/deploy', passphrase: 'phrase', note: 'ci' })
    expect(key.hasPassphrase).toBe(true)
    expect(key.exists).toBe(false)
    const host = store.create(store.resolveManagedKey({
      alias: 'a',
      host: 'h',
      user: 'u',
      auth: { kind: 'key', keyPath: '', passphrase: undefined },
      managedKeyId: key.id,
    }))
    expect(host.auth.keyPath).toBe(join(process.env.HOME ?? '', '.ssh/deploy'))
    expect(host.auth.passphrase).toBe('phrase')
    expect(store.listKeys()[0]?.usedBy).toEqual(['a'])
    const updated = store.updateKey(key.id, { name: 'deploy-2', passphrase: null })
    expect(updated.name).toBe('deploy-2')
    expect(updated.hasPassphrase).toBe(false)
    store.deleteKey(key.id)
    expect(store.listKeys()).toEqual([])
  })
})

describe('normalizers', () => {
  it('normalizes agent paths, proxy commands and ForwardAgent', () => {
    expect(normalizeProxyCommand(' none ')).toBeUndefined()
    expect(normalizeProxyCommand(' ssh -W %h:%p bastion ')).toBe('ssh -W %h:%p bastion')
    expect(parseForwardAgentValue('yes')).toBe(true)
    expect(parseForwardAgentValue('no')).toBe(false)
    expect(normalizeAgentPath('SSH_AUTH_SOCK')).toBe(process.env.SSH_AUTH_SOCK || undefined)
  })
})

describe('DSH store import', () => {
  it('imports hosts and keys without overwriting existing aliases', () => {
    const dir = tempDir()
    const dsh = join(dir, 'dsh-ssh.json')
    writeFileSync(dsh, JSON.stringify({
      version: 1,
      hosts: [
        { alias: 'existing', host: 'old', port: 22, user: 'u', auth: { kind: 'password', password: 'p' }, proxyJump: [], tags: [], createdAt: 1, updatedAt: 1 },
        { alias: 'imported', host: 'new', port: 2222, user: 'u', auth: { kind: 'password', password: 'p' }, proxyJump: [], tags: ['dsh'], createdAt: 1, updatedAt: 1 },
      ],
      keys: [{ id: 'k1', name: 'dsh-key', path: '/tmp/dsh-key', createdAt: 1, updatedAt: 1 }],
    }))
    const store = new HostStore(join(dir, 'hosts.json'), undefined, dsh)
    store.create({ alias: 'existing', host: 'keep', user: 'u', auth: { kind: 'password', password: 'p' } })
    const result = store.importFromDshStore()
    expect(result.imported).toBe(1)
    expect(result.skipped).toBe(1)
    expect(result.keysImported).toBe(1)
    expect(store.find('existing')?.host).toBe('keep')
    expect(store.find('imported')?.port).toBe(2222)
    expect(store.listKeys()[0]?.name).toBe('dsh-key')
  })
})
