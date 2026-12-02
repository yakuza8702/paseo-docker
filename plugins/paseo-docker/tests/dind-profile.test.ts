/**
 * DinD profile contract tests.
 *
 * These run without Docker: they exercise the server-side scope, the
 * profile-specific grant file, the runtime provisioning helper (in a temp
 * PASEO_HOME) and the tracked compose files. No live daemon or home is touched.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

import { parse as parseYaml } from 'yaml'

import { createRunner } from '../server/docker'
import { DIND_DOCKER_BIN, dindLocalEndpoint, pinLocalArgv, pinLocalEnv } from '../server/dind'
import { DockerEngine } from '../server/engine'
import { beginGrant, checkGrant, grantState, grantsPath, revokeGrant, type Capability } from '../server/grants'
import { assertTargetAllowed, dindProfile, filterTargets, localOnly } from '../server/scope'
import { listTargets, saveTarget } from '../server/store'

const SETTINGS = {
  enabled: true,
  announceToAgent: false,
  dockerBin: 'docker',
  allowMutations: true,
  allowExec: true,
  execTimeoutSec: 30,
  pollIntervalSec: 5,
  logTailDefault: 200,
  maxOutputKb: 512,
  allowProxyCommand: false,
}

function withEnv<T>(name: string, value: string | undefined, run: () => T): T {
  const previous = process.env[name]
  try {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
    return run()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'paseo-docker-dind-test-'))
}

function seedTargets(): void {
  saveTarget({ name: 'local', kind: 'local', port: 22, auth: 'agent' })
  saveTarget({ name: 'remote', kind: 'ssh', host: 'example.invalid', username: 'tester', port: 22, auth: 'agent' })
}

function provision(home: string, enabled: string): { status: number | null; stdout: string; stderr: string } {
  const script = resolve(__dirname, '..', '..', 'scripts', 'provision-dind-profile.sh')
  return spawnSync('bash', [script], {
    env: { ...process.env, PASEO_HOME: home, PASEO_DOCKER_DIND: enabled },
    encoding: 'utf8',
  }) as unknown as { status: number | null; stdout: string; stderr: string }
}

test('DinD exposes SSH targets while an explicit local-only scope hides and protects them', () => {
  const home = makeHome()
  try {
    withEnv('PASEO_HOME', home, () => {
      seedTargets()
      const engine = new DockerEngine(SETTINGS as any)

      withEnv('PASEO_DOCKER_DIND', undefined, () => {
        assert.equal(dindProfile(), false)
        assert.equal(localOnly(), false)
        assert.deepEqual(engine.targets().map(target => target.name).sort(), ['local', 'remote'])
        assert.equal(filterTargets([{ kind: 'local' }, { kind: 'ssh' }]).length, 2)
        assert.doesNotThrow(() => assertTargetAllowed({ kind: 'ssh', name: 'remote' }))
      })

      withEnv('PASEO_DOCKER_DIND', '1', () => {
        assert.equal(dindProfile(), true)
        assert.equal(localOnly(), false)
        assert.deepEqual(engine.targets().map(target => target.name).sort(), ['local', 'remote'])
        assert.equal(engine.pickTarget('remote').kind, 'ssh')
        assert.equal(engine.pickTarget().name, 'local')
        const added = engine.saveTarget({ name: 'remote-2', kind: 'ssh', host: 'example.invalid', username: 'tester' })
        assert.equal(added.kind, 'ssh')
        assert.equal(engine.deleteTarget(added.name), true)

        withEnv('PASEO_DOCKER_LOCAL_ONLY', '1', () => {
          assert.equal(localOnly(), true)
          assert.deepEqual(engine.targets().map(target => target.name), ['local'])
          assert.throws(() => engine.pickTarget('remote'), /unknown Docker target/)
          assert.throws(() => engine.saveTarget(added), /only the local engine/)
          assert.throws(() => engine.deleteTarget('remote'), /only the local engine/)
          assert.throws(() => engine.saveTarget({ name: ' remote ', kind: 'local' }), /only the local engine/)
        })
      })

      withEnv('PASEO_DOCKER_DIND', undefined, () => {
        withEnv('PASEO_DOCKER_LOCAL_ONLY', '1', () => {
          assert.equal(dindProfile(), false)
          assert.equal(localOnly(), true)
          assert.deepEqual(engine.targets().map(target => target.name), ['local'])
          assert.equal(grantsPath().endsWith('/grants.json'), true)
        })
      })
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DinD ensures a local target and reserves saved SSH names', async () => {
  const home = makeHome()
  const previous = {
    PASEO_HOME: process.env.PASEO_HOME,
    PASEO_DOCKER_DIND: process.env.PASEO_DOCKER_DIND,
    PASEO_DOCKER_DIND_HOST: process.env.PASEO_DOCKER_DIND_HOST,
  }
  try {
    process.env.PASEO_HOME = home
    process.env.PASEO_DOCKER_DIND = '1'
    process.env.PASEO_DOCKER_DIND_HOST = `unix://${home}/missing.sock`

    saveTarget({ name: 'local', kind: 'ssh', host: 'example.invalid', username: 'tester', port: 22, auth: 'agent' })
    const engine = new DockerEngine(SETTINGS as any)
    assert.deepEqual(engine.targets().map(target => target.name), ['local'])

    const ensured = engine.ensureLocalTarget()
    assert.deepEqual(ensured, { name: 'local-2', created: true })
    assert.deepEqual(engine.targets().map(target => target.name).sort(), ['local', 'local-2'])
    assert.equal(engine.pickTarget().name, 'local-2')
    assert.equal(listTargets().find(target => target.name === 'local')?.kind, 'ssh')

    const connected = await engine.connectLocal()
    assert.equal(connected.name, 'local-2')
    assert.equal(connected.created, false)
    assert.equal(engine.deleteTarget('local-2'), true)
    assert.deepEqual(engine.targets().map(target => target.name), ['local'])
    assert.equal(listTargets().find(target => target.name === 'local')?.kind, 'ssh')
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(home, { recursive: true, force: true })
  }
})

test('SSH commands use independent grants at both the one-shot and streaming boundaries', async () => {
  const target = { name: 'remote', kind: 'ssh', spec: { host: 'example.invalid', port: 22, username: 'tester' } }
  const calls: string[][] = []
  const capture = async (_spec: unknown, argv: string[]) => { calls.push(argv) }
  const remote = { run: capture, stream: capture }
  const handlers = { onStdout() {}, onStderr() {} }
  const approved = new Set<Capability>()
  const runner = createRunner({
    target, remote,
    authorizeSsh(capability: Capability) {
      if (!approved.has(capability)) throw new Error(`missing ${capability} grant`)
    },
  })
  const diagnostic = ['docker', 'network', 'inspect', 'my-network']
  const follow = ['docker', 'logs', '--follow', 'example']
  const exec = ['docker', 'exec', 'example', 'sh', '-c', 'true']

  await runner.run(diagnostic, {})
  await runner.stream(follow, handlers, undefined)
  await assert.rejects(runner.run(exec, {}), /missing allowExec grant/)
  approved.add('allowExec')
  await runner.run(exec, {})
  for (const command of [
    ['docker', 'restart', 'example'],
    ['docker', 'pull', 'alpine'],
    ['docker', 'image', 'rm', 'alpine'],
    ['docker', 'network', 'prune', '-f'],
    ['docker', 'volume', 'rm', 'example'],
  ]) {
    await assert.rejects(runner.run(command, {}), /missing allowMutations grant/)
    await assert.rejects(runner.stream(command, handlers, undefined), /missing allowMutations grant/)
  }
  approved.add('allowMutations')
  const pull = ['docker', 'pull', 'alpine']
  await runner.stream(pull, handlers, undefined)
  await assert.rejects(runner.run(['docker', 'system', 'prune'], {}), /Unsupported Docker command/)
  assert.deepEqual(calls, [diagnostic, follow, exec, pull])
})

test('SSH grants are isolated by target, capability, and connection identity', async () => {
  const home = makeHome()
  try {
    const env = { PASEO_HOME: home, PASEO_DOCKER_DIND: '1', PASEO_DOCKER_ALLOW_EXEC: '1', PASEO_DOCKER_ALLOW_MUTATIONS: '1' }
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
    Object.assign(process.env, env)
    try {
      seedTargets()
      const engine = new DockerEngine(SETTINGS)
      const backup = engine.saveTarget({ name: 'backup', kind: 'ssh', host: 'example.invalid', username: 'tester' })
      const scope = engine.sshGrantScope('remote')
      const backupScope = engine.sshGrantScope(backup.name)
      const remote = engine.pickTarget('remote')
      assert.equal(engine.requireCapability(undefined, 'allowExec').kind, 'local')
      assert.equal(grantState('allowExec', scope).granted, false)
      assert.throws(() => engine.requireCapability('remote', 'allowExec'), /its own Allow exec/)
      const runningApi = engine.apiFor('remote').api
      await assert.rejects(runningApi.exec('example', 'true', 1000), /its own Allow exec/)

      const pending = beginGrant('allowExec', scope)
      assert.ok(pending.pendingCommand)
      assert.equal(spawnSync('bash', ['-c', pending.pendingCommand]).status, 0)
      assert.equal(checkGrant('allowExec', backupScope).granted, false)
      assert.equal(checkGrant('allowMutations', scope).granted, false)
      assert.equal(checkGrant('allowExec', scope).granted, true)
      assert.equal(statSync(grantsPath(scope)).mode & 0o777, 0o600)
      assert.equal(engine.requireCapability('remote', 'allowExec').name, 'remote')
      assert.throws(() => engine.requireCapability('remote', 'allowMutations'), /its own Allow changes/)
      await assert.rejects(runningApi.pullStream('alpine', {}, undefined), /its own Allow changes/)
      assert.throws(() => engine.requireCapability('backup', 'allowExec'), /its own Allow exec/)
      const remoteOnly = new DockerEngine({ ...SETTINGS, allowExec: false, allowMutations: false })
      assert.deepEqual(remoteOnly.toolCapabilities(), { allowExec: true, allowMutations: false })

      engine.saveTarget({ ...remote, host: 'another.example.invalid' })
      assert.throws(() => engine.requireCapability('remote', 'allowExec'), /its own Allow exec/)
      engine.saveTarget(remote)
      assert.equal(grantState('allowExec', scope).granted, false)

      const replacement = beginGrant('allowExec', scope)
      assert.ok(replacement.pendingCommand)
      assert.equal(spawnSync('bash', ['-c', replacement.pendingCommand]).status, 0)
      assert.equal(checkGrant('allowExec', scope).granted, true)
      revokeGrant('allowExec', scope)
      await assert.rejects(runningApi.exec('example', 'true', 1000), /its own Allow exec/)
      assert.deepEqual(remoteOnly.toolCapabilities(), { allowExec: false, allowMutations: false })
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the DinD endpoint pins the binary, host, config and context', () => {
  const home = makeHome()
  try {
    withEnv('PASEO_HOME', home, () => {
      withEnv('DOCKER_CONTEXT', 'remote-context', () => {
        withEnv('DOCKER_CONFIG', '/tmp/user-docker-config', () => {
          withEnv('PASEO_DOCKER_DIND_HOST', 'unix:///run/paseo-dind/docker.sock', () => {
            withEnv('PASEO_DOCKER_DIND_TLS_VERIFY', undefined, () => {
              withEnv('PASEO_DOCKER_DIND_CERT_PATH', undefined, () => {
                const endpoint = dindLocalEndpoint()
                assert.equal(endpoint.bin, DIND_DOCKER_BIN)
                assert.equal(endpoint.host, 'unix:///run/paseo-dind/docker.sock')
                assert.deepEqual(endpoint.globalArgs, ['--host', endpoint.host, '--config', endpoint.configDir])
                assert.equal(endpoint.env.DOCKER_CONTEXT, undefined)
                assert.equal(endpoint.env.DOCKER_HOST, endpoint.host)
                assert.equal(endpoint.env.DOCKER_CONFIG, endpoint.configDir)
                assert.deepEqual(
                  pinLocalArgv(['docker', 'ps'], endpoint),
                  [DIND_DOCKER_BIN, '--host', endpoint.host, '--config', endpoint.configDir, 'ps'],
                )
                assert.equal(pinLocalEnv(endpoint).DOCKER_CONTEXT, undefined)
              })
            })
          })

          withEnv('PASEO_DOCKER_DIND_HOST', 'tcp://dind:2376', () => {
            withEnv('PASEO_DOCKER_DIND_TLS_VERIFY', '1', () => {
              withEnv('PASEO_DOCKER_DIND_CERT_PATH', '/certs/client', () => {
                const endpoint = dindLocalEndpoint()
                assert.ok(endpoint.globalArgs.includes('--tlsverify'))
                assert.ok(endpoint.globalArgs.includes('/certs/client/ca.pem'))
                assert.ok(endpoint.globalArgs.includes('/certs/client/cert.pem'))
                assert.ok(endpoint.globalArgs.includes('/certs/client/key.pem'))
                assert.equal(endpoint.env.DOCKER_TLS_VERIFY, '1')
                assert.equal(endpoint.env.DOCKER_CERT_PATH, '/certs/client')
                assert.equal(endpoint.env.DOCKER_CONTEXT, undefined)
              })
            })
          })
        })
      })
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('local run and stream both apply the DinD pin', async () => {
  const pin = {
    bin: '/bin/echo',
    host: 'unix:///pinned.sock',
    globalArgs: ['--host', 'unix:///pinned.sock', '--config', '/tmp/pinned-docker-config'],
    env: { ...process.env, DOCKER_CONTEXT: 'must-not-leak' },
    configDir: '/tmp/pinned-docker-config',
  }
  const runner = createRunner({
    target: { name: 'local', kind: 'local' },
    remote: null as any,
    logger: null as any,
    localPin: pin,
  })

  const oneShot = await runner.run(['/usr/bin/docker', 'ps'], {})
  assert.match(oneShot.stdout, /--host unix:\/\/\/pinned\.sock --config \/tmp\/pinned-docker-config ps/)

  const chunks: string[] = []
  const streamed = await runner.stream(
    ['/usr/bin/docker', 'events'],
    { onStdout(text: string) { chunks.push(text) }, onStderr() {} },
    undefined,
  )
  assert.equal(streamed.code, 0)
  assert.match(chunks.join(''), /--host unix:\/\/\/pinned\.sock --config \/tmp\/pinned-docker-config events/)
})

test('DinD grants use a profile-specific file and cannot leak into the default profile', () => {
  const home = makeHome()
  try {
    withEnv('PASEO_HOME', home, () => {
      const pluginDir = join(home, 'plugin-paseo-docker')
      mkdirSync(pluginDir, { recursive: true, mode: 0o700 })

      writeFileSync(
        join(pluginDir, 'grants-dind.json'),
        JSON.stringify({ version: 1, grants: [{ capability: 'allowMutations', grantedAt: '2026-01-01T00:00:00Z' }] }),
        { mode: 0o600 },
      )

      withEnv('PASEO_DOCKER_DIND', '1', () => {
        assert.equal(grantsPath().endsWith('/grants-dind.json'), true)
        assert.equal(grantState('allowMutations').granted, true)
        assert.equal(grantState('allowExec').granted, false)
      })

      withEnv('PASEO_DOCKER_DIND', undefined, () => {
        assert.equal(grantsPath().endsWith('/grants.json'), true)
        assert.equal(grantState('allowMutations').granted, false)

        writeFileSync(
          join(pluginDir, 'grants.json'),
          JSON.stringify({ version: 1, grants: [{ capability: 'allowExec', grantedAt: '2026-01-01T00:00:00Z' }] }),
          { mode: 0o600 },
        )
        assert.equal(grantState('allowExec').granted, true)
        assert.equal(grantState('allowMutations').granted, false)
      })
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the runtime provisioning helper writes 0600 contract files and never overwrites', () => {
  const home = makeHome()
  try {
    const grants = join(home, 'plugin-paseo-docker', 'grants-dind.json')
    const preferences = join(home, 'plugin-settings', 'paseo-docker', 'preferences.json')

    const assertOk = (result: ReturnType<typeof provision>): void => {
      assert.equal(result.status, 0, result.stderr || result.stdout)
    }

    assertOk(provision(home, '1'))
    assert.equal(existsSync(grants), true)
    assert.equal(existsSync(preferences), true)
    assert.equal(statSync(grants).mode & 0o777, 0o600)
    assert.equal(statSync(preferences).mode & 0o777, 0o600)

    const grantFile = JSON.parse(readFileSync(grants, 'utf8'))
    assert.deepEqual(grantFile.grants.map((entry: { capability: string }) => entry.capability).sort(), ['allowExec', 'allowMutations'])
    const preferencesFile = JSON.parse(readFileSync(preferences, 'utf8'))
    assert.equal(preferencesFile.values.allowMutations, true)
    assert.equal(preferencesFile.values.allowExec, true)
    assert.equal(preferencesFile.values.enabled, true)

    withEnv('PASEO_HOME', home, () => withEnv('PASEO_DOCKER_DIND', '1', () => {
      assert.equal(grantState('allowMutations').granted, true)
      assert.equal(grantState('allowExec').granted, true)
    }))

    writeFileSync(grants, JSON.stringify({ version: 1, grants: [{ capability: 'allowMutations', grantedAt: 'kept' }] }), { mode: 0o600 })
    assertOk(provision(home, '1'))
    assert.deepEqual(
      JSON.parse(readFileSync(grants, 'utf8')).grants.map((entry: { capability: string }) => entry.capability),
      ['allowMutations'],
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the provisioning helper enables an existing settings file once and keeps later edits', () => {
  const home = makeHome()
  try {
    const settingsDir = join(home, 'plugin-settings', 'paseo-docker')
    const preferences = join(settingsDir, 'preferences.json')
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 })
    writeFileSync(preferences, JSON.stringify({
      version: 1,
      values: {
        enabled: true,
        announceToAgent: false,
        dockerBin: 'docker',
        allowMutations: false,
        allowExec: false,
        execTimeoutSec: 42,
        pollIntervalSec: 9,
        logTailDefault: 200,
        maxOutputKb: 512,
        allowProxyCommand: false,
      },
    }), { mode: 0o600 })

    const first = provision(home, '1')
    assert.equal(first.status, 0, first.stderr || first.stdout)
    const merged = JSON.parse(readFileSync(preferences, 'utf8'))
    assert.equal(merged.values.allowMutations, true)
    assert.equal(merged.values.allowExec, true)
    assert.equal(merged.values.execTimeoutSec, 42)
    assert.equal(merged.values.announceToAgent, false)
    assert.equal(existsSync(join(home, 'plugin-paseo-docker', '.dind-profile-provisioned')), true)

    // A later switch-off is a user decision: the marker keeps it off.
    merged.values.allowMutations = false
    writeFileSync(preferences, JSON.stringify(merged), { mode: 0o600 })
    const second = provision(home, '1')
    assert.equal(second.status, 0, second.stderr || second.stdout)
    assert.equal(JSON.parse(readFileSync(preferences, 'utf8')).values.allowMutations, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the provisioning helper is a no-op outside the DinD profile', () => {
  const home = makeHome()
  try {
    const result = provision(home, '0')
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.equal(existsSync(join(home, 'plugin-paseo-docker', 'grants-dind.json')), false)
    assert.equal(existsSync(join(home, 'plugin-settings', 'paseo-docker', 'preferences.json')), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('compose, Dockerfile and workflow keep the DinD profiles constrained', () => {
  const repoRoot = resolve(__dirname, '..', '..', '..', '..')
  const parseOpts = { logLevel: 'silent' as const }
  const dind = parseYaml(readFileSync(join(repoRoot, 'docker-compose.dind.yml'), 'utf8'), parseOpts) as any
  const sysbox = parseYaml(readFileSync(join(repoRoot, 'docker-compose.dind-sysbox.yml'), 'utf8'), parseOpts) as any
  const base = parseYaml(readFileSync(join(repoRoot, 'docker-compose.yml'), 'utf8'), parseOpts) as any
  const dockerfile = readFileSync(join(repoRoot, 'Dockerfile'), 'utf8')
  const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'build-publish.yml'), 'utf8')
  const dockerScreen = readFileSync(join(repoRoot, 'plugins', 'paseo-docker', 'client', 'DockerScreen.tsx'), 'utf8')

  const engine = dind.services.dind
  assert.equal(engine.privileged, true)
  assert.equal(engine.ports, undefined)
  assert.equal(engine.environment.DOCKER_TLS_CERTDIR, '')
  assert.equal(engine.environment.DOCKER_HOST, 'unix:///run/paseo-dind/docker.sock')
  assert.equal(engine.command[0], '/bin/sh')
  assert.equal(engine.command[1], '-ec')
  const command = (engine.command as string[]).join(' ')
  // Compose turns `$$` into a literal `$`; the rendered runtime script must
  // retain shell variables and awk fields, not have them interpolated away.
  const renderedCommand = command.replace(/\$\$/g, '$')
  assert.match(command, /\$\$group_name/)
  assert.match(renderedCommand, /unix:\/\/\/run\/paseo-dind\/docker\.sock/)
  assert.match(renderedCommand, /\$3 == 2375/)
  assert.match(renderedCommand, /addgroup -g 2375/)
  assert.match(renderedCommand, /--group="\$group_name"/)
  assert.match(renderedCommand, /exec \/usr\/local\/bin\/dockerd-entrypoint\.sh dockerd/)
  assert.equal(renderedCommand.includes('$$'), false)
  assert.doesNotMatch(command, /--group=docker/)
  assert.doesNotMatch(command, /tcp:\/\//)
  assert.deepEqual(engine.volumes, ['dind-data:/var/lib/docker', 'dind-sock:/run/paseo-dind'])
  assert.ok(Object.prototype.hasOwnProperty.call(dind.networks, 'dind-egress'))
  assert.equal(JSON.stringify(engine.volumes).includes('/var/run/docker.sock'), false)

  const app = dind.services.paseo
  assert.equal(app.environment.PASEO_DOCKER_DIND, '1')
  assert.equal(app.environment.PASEO_DOCKER_DIND_HOST, 'unix:///run/paseo-dind/docker.sock')
  assert.equal(app.environment.DOCKER_HOST, 'unix:///run/paseo-dind/docker.sock')
  assert.equal(app.privileged, undefined)
  assert.equal(app.depends_on.dind.condition, 'service_healthy')
  assert.ok(app.group_add.includes('paseo-dind'))
  assert.ok(app.volumes.includes('dind-sock:/run/paseo-dind:ro'))
  assert.deepEqual(app.ports, ['127.0.0.1:6767:6767', '127.0.0.1:53682:53682'])
  assert.equal(JSON.stringify(app.volumes).includes('/var/run/docker.sock'), false)
  assert.ok(base.services.paseo.cap_drop.includes('ALL'))
  assert.ok(base.services.paseo.security_opt.includes('no-new-privileges:true'))
  assert.equal(app.cap_drop, undefined)
  assert.equal(app.security_opt, undefined)

  const sysEngine = sysbox.services.dind
  assert.equal(sysEngine.runtime, 'sysbox-runc')
  assert.equal(sysEngine.privileged, false)
  assert.equal(sysEngine.environment.DOCKER_TLS_CERTDIR, '/certs')
  assert.equal(sysEngine.environment.DOCKER_TLS_SAN, 'DNS:dind')
  assert.equal(sysEngine.ports, undefined)
  assert.deepEqual(sysEngine.command, ['--log-level=info'])
  assert.deepEqual(sysEngine.volumes, ['dind-data:/var/lib/docker', 'dind-certs:/certs'])
  assert.ok(sysEngine.networks.includes('dind-egress'))
  assert.ok(sysEngine.networks.includes('dind-tls'))

  const certInit = sysbox.services['dind-certs-init']
  assert.equal(certInit.network_mode, 'none')
  assert.equal(certInit.depends_on.dind.condition, 'service_healthy')
  assert.ok(certInit.volumes.includes('dind-certs:/source:ro'))
  assert.ok(certInit.volumes.includes('dind-client-certs:/client'))
  const certInitCommand = certInit.command.join('\n')
  assert.match(certInitCommand, /cp \/source\/client\/ca\.pem \/client\/\.ca\.pem\.tmp/)
  assert.match(certInitCommand, /rm -f \/client\/\.ca\.pem\.tmp/)
  assert.match(certInitCommand, /chmod 0444 \/client\/\.ca\.pem\.tmp/)
  assert.match(certInitCommand, /mv -f \/client\/\.ca\.pem\.tmp \/client\/ca\.pem/)

  const sysApp = sysbox.services.paseo
  assert.match(sysApp.environment.PASEO_PASSWORD, /PASEO_DIND_SYSBOX_PASSWORD/)
  assert.equal(sysApp.environment.PASEO_DOCKER_DIND, '1')
  assert.equal(sysApp.environment.PASEO_DOCKER_DIND_HOST, 'tcp://dind:2376')
  assert.equal(sysApp.environment.PASEO_DOCKER_DIND_TLS_VERIFY, '1')
  assert.equal(sysApp.environment.PASEO_DOCKER_DIND_CERT_PATH, '/certs/client')
  assert.equal(sysApp.environment.DOCKER_HOST, 'tcp://dind:2376')
  assert.equal(sysApp.environment.DOCKER_TLS_VERIFY, '1')
  assert.equal(sysApp.environment.DOCKER_CERT_PATH, '/certs/client')
  assert.deepEqual(sysApp.volumes, ['dind-client-certs:/certs/client:ro'])
  assert.deepEqual(sysApp.networks, ['dind-tls'])
  assert.deepEqual(sysApp.ports, ['127.0.0.1:6767:6767', '127.0.0.1:53682:53682'])
  assert.equal(sysApp.depends_on.dind.condition, 'service_healthy')
  assert.equal(sysApp.depends_on['dind-certs-init'].condition, 'service_completed_successfully')
  assert.equal(sysApp.cap_drop, undefined)
  assert.equal(sysApp.security_opt, undefined)
  assert.equal(JSON.stringify(sysApp.volumes).includes('dind-sock'), false)
  assert.equal(JSON.stringify(sysApp.volumes).includes('dind-certs:/certs'), false)
  assert.equal(JSON.stringify(sysbox).includes('dind-sock'), false)
  assert.equal(JSON.stringify(sysbox.services.dind.volumes).includes('/var/run/docker.sock'), false)
  assert.equal(JSON.stringify(sysApp.volumes).includes('/var/run/docker.sock'), false)
  assert.equal(JSON.stringify(base).includes('/var/run/docker.sock'), false)

  assert.match(dockerfile, /ARG PASEO_BASE_IMAGE=ghcr\.io\/getpaseo\/paseo:latest/)
  assert.match(dockerfile, /FROM \$\{PASEO_BASE_IMAGE\}/)
  assert.match(dockerfile, /groupadd --gid 2375 paseo-dind/)
  assert.match(dockerfile, /usermod --append --groups paseo-dind paseo/)
  assert.match(dockerfile, /PASEO_PLUGINS=.*\/opt\/paseo-plugins\/paseo-docker/)

  assert.match(workflow, /RepoDigests/)
  assert.match(workflow, /Reclaim disposable runner disk/)
  assert.match(workflow, /\/usr\/local\/lib\/android/)
  assert.match(workflow, /\/usr\/share\/dotnet/)
  assert.match(workflow, /\/opt\/ghc/)
  assert.match(workflow, /\/opt\/hostedtoolcache\/CodeQL/)
  assert.match(workflow, /df -h \//)
  assert.match(workflow, /docker image prune -af/)
  assert.match(workflow, /driver: docker/)
  assert.doesNotMatch(workflow, /driver:\s*docker-container/)
  assert.match(workflow, /PASEO_BASE_IMAGE=\$\{\{ steps\.upstream\.outputs\.image \}\}/)
  assert.match(workflow, /load: true/)
  assert.match(workflow, /push: false/)
  assert.match(workflow, /docker exec paseo docker info --format/)
  assert.match(workflow, /docker exec paseo docker run --rm hello-world/)
  assert.doesNotMatch(workflow, /docker exec -u /)
  assert.match(workflow, /paseo plugin ls --json/)
  assert.match(workflow, /"\/opt\/paseo-plugins\/" \+ \$slug/)
  assert.match(workflow, /bundled_running\("paseo-docker"\)/)
  assert.match(workflow, /\.status == "running" and \.path == \$src/)
  assert.match(workflow, /allowMutations/)
  assert.match(workflow, /allowExec/)
  assert.match(workflow, /grants-dind\.json/)
  assert.match(workflow, /stat -c %a/)
  assert.match(workflow, /test -w \/home\/paseo/)
  assert.match(workflow, /trap cleanup EXIT/)
  assert.match(workflow, /if: always\(\)/)
  assert.match(workflow, /docker push "\$tag"/)
  assert.match(dockerScreen, /--context', 'default'/)
  assert.match(dockerScreen, /\/usr\/bin\/docker/)
})
