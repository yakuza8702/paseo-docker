/**
 * Capability and tool projection.
 *
 * Kept separate from the plugin entry point so the DinD tests can exercise the
 * exact same "settings AND grant" rule and the exact same tool list without
 * loading the Paseo plugin runtime.
 */

export interface CapabilitySettings {
  allowMutations: boolean
  allowExec: boolean
}

/** A capability is effective only when the settings switch AND the grant agree. */
export function effectiveCapabilities(
  settings: CapabilitySettings,
  granted: CapabilitySettings,
): CapabilitySettings {
  return {
    allowMutations: settings.allowMutations && granted.allowMutations,
    allowExec: settings.allowExec && granted.allowExec,
  }
}

const READ_TOOLS = [
  'docker_targets', 'docker_connect_local', 'docker_ps', 'docker_attention', 'docker_inspect',
  'docker_logs', 'docker_logs_grep', 'docker_stats', 'docker_events', 'docker_images',
  'docker_image_inspect', 'docker_networks', 'docker_volumes',
]

const MUTATION_TOOLS = ['docker_action', 'docker_image_remove', 'docker_image_prune', 'docker_image_pull']
const EXEC_TOOLS = ['docker_exec']

export function toolsFor(settings: CapabilitySettings): string[] {
  return [
    ...READ_TOOLS,
    ...(settings.allowMutations ? MUTATION_TOOLS : []),
    ...(settings.allowExec ? EXEC_TOOLS : []),
  ]
}
