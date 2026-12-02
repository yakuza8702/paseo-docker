#!/usr/bin/env bash
#
# Supervisor in front of the stock Paseo entrypoint.
#
# The stock entrypoint (from the base image) owns the mkdir/chown dance and the
# final `exec gosu paseo node .../supervisor-entrypoint.js`. We keep it as the
# real daemon process and only add three things around it:
#
#   1. a readable permission check that fires BEFORE the stock entrypoint's
#      `mkdir -p` can die with a cryptic "Permission denied" under `set -e`;
#   2. a one-shot, background plugin bootstrap that runs against the live
#      daemon (plugins cannot be baked into the image, the volume hides them);
#   3. signal forwarding so `docker stop` shuts the daemon down cleanly.
set -euo pipefail

readonly LOG_PREFIX='[paseo-entrypoint]'

log()  { printf '%s %s\n' "${LOG_PREFIX}" "$*"; }
warn() { printf '%s WARN: %s\n' "${LOG_PREFIX}" "$*" >&2; }
err()  { printf '%s ERROR: %s\n' "${LOG_PREFIX}" "$*" >&2; }
blank(){ printf '%s\n' "${LOG_PREFIX}"; }

is_root() { [ "$(id -u)" -eq 0 ]; }

is_truthy() {
  case "${1:-}" in
    1|true|TRUE|True|yes|YES|on|ON) return 0 ;;
    *) return 1 ;;
  esac
}

# The bootstrap marker is keyed by the source list, not by "a bootstrap ran
# once". Adding a bundled plugin to an existing home therefore re-runs the
# idempotent reconcile instead of being skipped by a stale marker.
plugins_hash() {
  printf '%s' "${PASEO_PLUGINS:-}" | sha256sum | awk '{print $1}'
}

# The stock entrypoint drops to `paseo` before touching the paseo CLI, so we do
# the same: running `paseo plugin ...` as root would create root-owned files in
# the state volume and fail to reach the daemon's IPC socket.
run_as_paseo() {
  if is_root && command -v gosu >/dev/null 2>&1; then
    gosu paseo "$@"
  else
    "$@"
  fi
}

# ---------------------------------------------------------------------------
# 1. Same defaults as the base entrypoint. `:=` keeps anything the user set.
# ---------------------------------------------------------------------------
: "${HOME:=/home/paseo}"
: "${PASEO_HOME:=${HOME}/.paseo}"
: "${PASEO_LISTEN:=0.0.0.0:6767}"
: "${PASEO_WEB_UI_ENABLED:=true}"
: "${CLAUDE_CONFIG_DIR:=${HOME}/.claude}"
: "${CODEX_HOME:=${HOME}/.codex}"
: "${XDG_CONFIG_HOME:=${HOME}/.config}"
: "${XDG_DATA_HOME:=${HOME}/.local/share}"
: "${XDG_STATE_HOME:=${HOME}/.local/state}"
: "${XDG_CACHE_HOME:=${HOME}/.cache}"
: "${NPM_CONFIG_CACHE:=${HOME}/.npm/_cacache}"

export HOME PASEO_HOME PASEO_LISTEN PASEO_WEB_UI_ENABLED \
       CLAUDE_CONFIG_DIR CODEX_HOME \
       XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME XDG_CACHE_HOME \
       NPM_CONFIG_CACHE

DAEMON_PID=''
BOOTSTRAP_PID=''
DAEMON_STATUS=''

# Maps a container path back to the bind-mount hint used by run.sh, so the error
# message below tells the user what to chown on the HOST.
host_hint() {
  case "$1" in
    /home/paseo) printf '%s' './paseo-home' ;;
    /home/paseo/workspace) printf '%s' './workspace' ;;
    *)           printf '%s' "$1" ;;
  esac
}

report_permission_problem() {
  local dir="$1" problem="$2" owner
  owner="$(stat -c '%u:%g' "${dir}" 2>/dev/null || printf 'unknown')"

  err "${dir} ${problem} for the current user (uid $(id -u), gid $(id -g); owner on disk ${owner})."
  blank
  err 'Why this stops now: the stock Paseo entrypoint runs "mkdir -p" over HOME and'
  err 'its state directories under "set -e". On an unwritable path that aborts the'
  err 'container with a bare permission error, so we check first and explain instead.'
  blank
  err 'Fix it once, on the host:'
  err "    sudo chown -R 1000:1000 $(host_hint "${dir}")"
  blank
  err 'Or start the stack with ./run.sh, which fixes ownership of ./paseo-home and'
  err './workspace before the container starts.'
}

# ---------------------------------------------------------------------------
# 2. Permission guard (runs before the stock entrypoint)
# ---------------------------------------------------------------------------
guard_writable_dir() {
  local dir="$1"

  if is_root; then
    # A bare `docker run` without run.sh starts as root. The stock entrypoint
    # only chowns directories that root already owns and then drops to paseo, so
    # handing the whole tree to 1000:1000 up front is what makes that path work.
    mkdir -p "${dir}"
    chown -R 1000:1000 "${dir}"
    return 0
  fi

  if [ ! -d "${dir}" ]; then
    if ! mkdir -p "${dir}" 2>/dev/null; then
      report_permission_problem "${dir}" 'cannot be created'
      return 1
    fi
    return 0
  fi

  if [ ! -w "${dir}" ]; then
    report_permission_problem "${dir}" 'is not writable'
    return 1
  fi

  return 0
}

# ---------------------------------------------------------------------------
# 3. Config seeding
# ---------------------------------------------------------------------------
# The daemon rewrites config.json on every start, so the file has to be right
# BEFORE it boots. Two root keys matter here:
#   pluginsEnabled: true  - without it an installed plugin stays "disabled"
#                           (verified: `plugin add` succeeds but status never
#                           leaves disabled until this flag is true)
#   daemon.relay.enabled  - false keeps the daemon on a direct connection only
# The file is created when missing: a fresh volume otherwise lets the daemon
# write its own default, which has pluginsEnabled unset.
ensure_config() {
  local cfg="${PASEO_HOME}/config.json"
  local listen="${PASEO_LISTEN:-0.0.0.0:6767}"

  # Created as paseo, not as the caller: on the root path a root-owned .paseo
  # would make the seed write fail and leave plugins disabled.
  if ! run_as_paseo mkdir -p "${PASEO_HOME}" 2>/dev/null; then
    warn "cannot create ${PASEO_HOME}; skipping config seed"
    return 0
  fi

  if ! run_as_paseo node -e '
const fs = require("fs");
const [file, listen] = process.argv.slice(1);
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(file, "utf8"));
} catch (e) {
  cfg = {}; // missing or unparsable: start from a minimal document
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
if (cfg.version === undefined) cfg.version = 1;
cfg.pluginsEnabled = true;
cfg.daemon = (cfg.daemon && typeof cfg.daemon === "object") ? cfg.daemon : {};
cfg.daemon.relay = (cfg.daemon.relay && typeof cfg.daemon.relay === "object") ? cfg.daemon.relay : {};
cfg.daemon.relay.enabled = false;
// Mirror the rest of the document the daemon writes on its own first run. A
// seed with only `version` and `listen` is treated as the complete config, so
// leaving these out can drop the web UI: app.paseo.sh is a different origin and
// needs its entry in daemon.cors.allowedOrigins. Existing values win.
cfg.daemon.cors = (cfg.daemon.cors && typeof cfg.daemon.cors === "object") ? cfg.daemon.cors : {};
if (!Array.isArray(cfg.daemon.cors.allowedOrigins)) {
  cfg.daemon.cors.allowedOrigins = ["https://app.paseo.sh"];
}
cfg.app = (cfg.app && typeof cfg.app === "object") ? cfg.app : {};
if (typeof cfg.app.baseUrl !== "string") cfg.app.baseUrl = "https://app.paseo.sh";
cfg.plugins = (cfg.plugins && typeof cfg.plugins === "object" && !Array.isArray(cfg.plugins)) ? cfg.plugins : {};
if (listen) cfg.daemon.listen = listen;
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + "\n");
' "${cfg}" "${listen}" 2>/dev/null; then
    warn "could not seed ${cfg} (plugins may stay disabled)"
    return 0
  fi

  log "config ready: pluginsEnabled=true relay=disabled listen=${listen}"
}

# ---------------------------------------------------------------------------
# 4. Plugin bootstrap helpers
# ---------------------------------------------------------------------------
listen_port() {
  local listen port
  listen="${PASEO_LISTEN:-0.0.0.0:6767}"
  port="${listen##*:}"
  case "${port}" in
    ''|*[!0-9]*) port=6767 ;;
  esac
  printf '%s' "${port}"
}

# The CLI states its own identity: re-adding `ajma/adb` fails with 'Plugin ID
# "adb" is already configured', so the slug is the ID `plugin ls` reports and
# the one `plugin enable` takes. Matching on the source alone misses that, and
# a missed match means the plugin is re-added on every start and fails forever.
# Some builds also expose a nested registry record, so every shape is accepted.
# A failed `paseo` call yields "not installed" and the caller falls back to
# `plugin add`, which is the authoritative signal.
plugin_is_installed() {
  local source="$1" slug="${1##*/}" json
  json="$(run_as_paseo paseo plugin ls --json 2>/dev/null || true)"
  [ -n "${json}" ] || return 1
  printf '%s' "${json}" | jq -e --arg src "${source}" --arg slug "${slug}" '
    (if type == "array" then . else [] end)
    | any(.[];
        (.id? == $src) or (.id? == $slug)
        or (.installation?.identity?.registry?.id? == $src)
        or (.installation?.identity?.registry?.id? == $slug))
  ' >/dev/null 2>&1
}

# Resolve the runtime id so `plugin enable` targets the real plugin.
plugin_id_for_source() {
  local source="$1" slug="${1##*/}" json
  json="$(run_as_paseo paseo plugin ls --json 2>/dev/null || true)"
  [ -n "${json}" ] || return 1
  printf '%s' "${json}" | jq -r --arg src "${source}" --arg slug "${slug}" '
    (if type == "array" then . else [] end)
    | map(select((.id? == $src) or (.id? == $slug)
        or (.installation?.identity?.registry?.id? == $src)
        or (.installation?.identity?.registry?.id? == $slug)))
    | (.[0].id? // empty)
  ' 2>/dev/null
}

# Current status of a plugin (running / disabled / error), empty when unknown.
plugin_status() {
  local source="$1" slug="${1##*/}" json
  json="$(run_as_paseo paseo plugin ls --json 2>/dev/null || true)"
  [ -n "${json}" ] || return 1
  printf '%s' "${json}" | jq -r --arg src "${source}" --arg slug "${slug}" '
    (if type == "array" then . else [] end)
    | map(select((.id? == $src) or (.id? == $slug)
        or (.installation?.identity?.registry?.id? == $src)
        or (.installation?.identity?.registry?.id? == $slug)))
    | (.[0].status? // empty)
  ' 2>/dev/null
}

# Runs a paseo subcommand and re-emits its output through our logger, so every
# line in `docker compose logs` carries the entrypoint prefix and the origin of
# a plugin failure is unambiguous. The exit status is preserved.
run_plugin_cmd() {
  local out rc line
  out="$(mktemp)"
  rc=0
  run_as_paseo "$@" >"${out}" 2>&1 || rc=$?
  if [ -s "${out}" ]; then
    while IFS= read -r line; do
      log "  ${line}"
    done <"${out}"
  fi
  rm -f "${out}"
  return "${rc}"
}

bootstrap_plugins() {
  local port health_url deadline now source id failures plugins_list
  port="$(listen_port)"
  health_url="http://127.0.0.1:${port}/api/health"
  deadline=$(( $(date +%s) + 180 ))
  plugins_list="${PASEO_PLUGINS:-}"

  log "plugin bootstrap: waiting for ${health_url} (up to 180s)"

  while ! curl -fsS --max-time 5 -o /dev/null "${health_url}" 2>/dev/null; do
    if ! kill -0 "${DAEMON_PID}" 2>/dev/null; then
      warn "plugin bootstrap: daemon (pid ${DAEMON_PID}) exited before it became healthy; plugins not installed"
      return 1
    fi
    now="$(date +%s)"
    if [ "${now}" -ge "${deadline}" ]; then
      warn "plugin bootstrap: ${health_url} was not healthy within 180s; plugins not installed, the next start retries"
      return 1
    fi
    sleep 2
  done

  log 'plugin bootstrap: daemon is healthy, reconciling PASEO_PLUGINS'

  failures=''
  # Word splitting is intended: PASEO_PLUGINS is a space-separated list, and a
  # stray comma is accepted as a separator so both list styles work.
  for source in ${plugins_list//,/ }; do
    if [ -z "${source}" ]; then
      continue
    fi

    if plugin_is_installed "${source}"; then
      log "plugin bootstrap: ${source} already installed, skipping add"
    else
      log "plugin bootstrap: installing ${source}"
      if run_plugin_cmd paseo plugin add "${source}"; then
        log "plugin bootstrap: installed ${source}"
      else
        # `plugin add` exits non-zero with 'Plugin ID "..." is already
        # configured' when it is present but the list we read was stale, so the
        # list is the source of truth, not the exit code.
        if plugin_is_installed "${source}"; then
          log "plugin bootstrap: ${source} is present after all, treating as installed"
        else
          warn "plugin bootstrap: FAILED to install ${source}"
          failures="${failures} ${source}"
          continue
        fi
      fi
    fi

    id="$(plugin_id_for_source "${source}" || true)"
    if [ -z "${id}" ]; then
      warn "plugin bootstrap: could not resolve the runtime id of ${source}"
      continue
    fi

    # A freshly added plugin is already running (verified: `plugin add` starts
    # it immediately once pluginsEnabled is true), and `plugin enable` then
    # fails with "Plugin is already running". That is success, not a warning.
    if plugin_status "${source}" | grep -Fxq 'running'; then
      log "plugin bootstrap: ${id} already running"
    elif run_plugin_cmd paseo plugin enable "${id}"; then
      log "plugin bootstrap: ${id} enabled"
    else
      warn "plugin bootstrap: could not enable ${id} (non-fatal; retry with: paseo plugin enable ${id})"
    fi
  done

  if [ -n "${failures}" ]; then
    warn "plugin bootstrap: incomplete, failing plugins:${failures}"
    warn "plugin bootstrap: marker ${PASEO_HOME}/.plugins-bootstrapped NOT written; the next start retries"
    return 1
  fi

  run_as_paseo mkdir -p "${PASEO_HOME}"
  local marker hash
  marker="${PASEO_HOME}/.plugins-bootstrapped"
  hash="$(plugins_hash)"
  if ! run_as_paseo sh -c 'printf "%s\n" "$1" > "$2"' sh "${hash}" "${marker}"; then
    warn "plugin bootstrap: all plugins installed, but the marker ${marker} could not be written; the next start reconciles again"
    return 0
  fi
  log "plugin bootstrap: all plugins installed for this source list; wrote ${marker}"
  return 0
}

# ---------------------------------------------------------------------------
# 5. Signals
# ---------------------------------------------------------------------------
shutdown() {
  local sig="${1:-TERM}"
  warn "received SIG${sig}; forwarding to daemon pid ${DAEMON_PID:-not-started}"

  if [ -n "${BOOTSTRAP_PID}" ] && kill -0 "${BOOTSTRAP_PID}" 2>/dev/null; then
    kill -TERM "${BOOTSTRAP_PID}" 2>/dev/null || true
  fi

  if [ -n "${DAEMON_PID}" ] && kill -0 "${DAEMON_PID}" 2>/dev/null; then
    kill -TERM "${DAEMON_PID}" 2>/dev/null || true
    # Reap here: after a trapped signal the outer `wait` may return early, and
    # exiting first would deny the daemon its graceful shutdown window.
    DAEMON_STATUS=0
    wait "${DAEMON_PID}" 2>/dev/null || DAEMON_STATUS=$?
  fi
}

trap 'shutdown TERM' TERM
trap 'shutdown INT' INT

# ---------------------------------------------------------------------------
# 6. Main
# ---------------------------------------------------------------------------
log "starting (uid=$(id -u) gid=$(id -g) home=${HOME} paseo_home=${PASEO_HOME} listen=${PASEO_LISTEN})"

if is_root; then
  log 'running as root: giving HOME and its workspace to 1000:1000, the daemon will drop to paseo'
fi

guard_writable_dir "${HOME}" || exit 1
# Paseo defaults a new workspace to ~/workspace, so that path must exist and be
# writable; otherwise the UI fails with "Parent directory not found".
guard_writable_dir "${HOME}/workspace" || exit 1

# Must happen before the daemon boots: it rewrites config.json on startup.
ensure_config

# The DinD profile preauthorizes the Docker plugin for its dedicated local
# engine. Provision its real grant and settings files now, before the plugin
# process starts. The helper is a no-op unless PASEO_DOCKER_DIND is truthy,
# never overwrites an existing file, and writes everything with umask 077.
if is_truthy "${PASEO_DOCKER_DIND:-0}"; then
  if [ ! -x /usr/local/bin/paseo-dind-provision ]; then
    err 'PASEO_DOCKER_DIND is set but /usr/local/bin/paseo-dind-provision is missing'
    exit 1
  fi
  log 'provisioning the DinD profile Docker-plugin grants and settings'
  if ! /usr/local/bin/paseo-dind-provision; then
    err 'could not provision the DinD profile Docker-plugin contract'
    exit 1
  fi
fi

readonly BASE_ENTRYPOINT='/usr/local/bin/paseo-docker-entrypoint'
if [ ! -x "${BASE_ENTRYPOINT}" ]; then
  err "${BASE_ENTRYPOINT} is missing; this image must be built FROM ghcr.io/getpaseo/paseo:latest"
  exit 1
fi

log "starting Paseo through ${BASE_ENTRYPOINT}"
# The stock entrypoint stays the foreground process of the container's child
# tree: it does the mkdir/chown work and gosu-drops to paseo itself.
"${BASE_ENTRYPOINT}" "$@" &
DAEMON_PID=$!
log "daemon pid ${DAEMON_PID}"

if [ "$#" -gt 0 ]; then
  # An explicit command was requested (e.g. `docker run ... paseo plugin ls`);
  # there is no daemon to wait for, so a bootstrap would only spin.
  log 'arguments supplied: running them through the base entrypoint, plugin bootstrap skipped'
elif is_truthy "${PASEO_PLUGIN_BOOTSTRAP:-0}"; then
  # The DinD profile must install the bundled Docker plugin even when a compose
  # override replaced PASEO_PLUGINS or when an existing home was bootstrapped
  # before the plugin existed.
  if is_truthy "${PASEO_DOCKER_DIND:-0}"; then
    if ! printf '%s' "${PASEO_PLUGINS:-}" | tr ' ,' '\n\n' | grep -Fxq '/opt/paseo-plugins/paseo-docker'; then
      PASEO_PLUGINS="${PASEO_PLUGINS:-} /opt/paseo-plugins/paseo-docker"
      export PASEO_PLUGINS
      log 'plugin bootstrap: DinD profile added the bundled Docker plugin to PASEO_PLUGINS'
    fi
  fi

  if [ -z "${PASEO_PLUGINS:-}" ]; then
    log 'PASEO_PLUGIN_BOOTSTRAP is on but PASEO_PLUGINS is empty, nothing to install'
  else
    desired_hash="$(plugins_hash)"
    if [ -f "${PASEO_HOME}/.plugins-bootstrapped" ] \
      && [ "$(cat "${PASEO_HOME}/.plugins-bootstrapped" 2>/dev/null || true)" = "${desired_hash}" ]; then
      log 'plugins already bootstrapped for this source list, skipping'
    else
      bootstrap_plugins &
      BOOTSTRAP_PID=$!
      log "plugin bootstrap running in background (pid ${BOOTSTRAP_PID})"
    fi
  fi
fi

# Foreground wait: the container's exit code is the daemon's exit code.
FINAL_STATUS=0
wait "${DAEMON_PID}" 2>/dev/null || FINAL_STATUS=$?
if [ -n "${DAEMON_STATUS}" ]; then
  FINAL_STATUS="${DAEMON_STATUS}"
fi

log "daemon pid ${DAEMON_PID} exited with status ${FINAL_STATUS}"
exit "${FINAL_STATUS}"
