/**
 * The DinD provisioned settings must satisfy the real plugin settings schema,
 * and the real capability/tool projection must actually attach the mutation and
 * exec tools when both the settings switch and the grant are true.
 *
 * This test runs as ESM so it can import the actual @getpaseo/plugin-backed
 * settings schema; the compiled CommonJS tests cover the grant file and scope.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

import { effectiveCapabilities, toolsFor } from '../server/capabilities.ts'
import { dockerSettings } from '../shared/settings.ts'

const script = fileURLToPath(new URL('../scripts/provision-dind-profile.sh', import.meta.url))

test('provisioned settings satisfy the real schema and enable the Docker tools', () => {
  const home = mkdtempSync(join(tmpdir(), 'paseo-docker-settings-test-'))
  try {
    const result = spawnSync('bash', [script], {
      env: { ...process.env, PASEO_HOME: home, PASEO_DOCKER_DIND: '1' },
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)

    const preferencesPath = join(home, 'plugin-settings', 'paseo-docker', 'preferences.json')
    const raw = JSON.parse(readFileSync(preferencesPath, 'utf8'))
    assert.equal(raw.version, 1)

    // This is the daemon's actual schema, not a hand-written shape.
    const values = dockerSettings.schema.parse(raw.values)
    assert.equal(values.allowMutations, true)
    assert.equal(values.allowExec, true)
    assert.equal(values.enabled, true)

    const granted = { allowMutations: true, allowExec: true }
    const effective = effectiveCapabilities(values, granted)
    assert.deepEqual(effective, { allowMutations: true, allowExec: true })

    const tools = toolsFor(effective)
    for (const tool of [
      'docker_targets',
      'docker_ps',
      'docker_action',
      'docker_image_remove',
      'docker_image_prune',
      'docker_image_pull',
      'docker_exec',
    ]) {
      assert.ok(tools.includes(tool), `expected ${tool}`)
    }

    const readOnly = toolsFor({ allowMutations: false, allowExec: false })
    assert.ok(readOnly.includes('docker_ps'))
    assert.ok(!readOnly.includes('docker_action'))
    assert.ok(!readOnly.includes('docker_exec'))
    assert.deepEqual(
      effectiveCapabilities({ allowMutations: true, allowExec: true }, { allowMutations: true, allowExec: false }),
      { allowMutations: true, allowExec: false },
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
