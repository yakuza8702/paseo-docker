#!/usr/bin/env bash
#
# Idempotent launcher: prepares the bind mounts, fixes their ownership, builds,
# starts the stack and waits until the daemon answers its health probe.
#
# The only privileged step is `chown -R 1000:1000` on the two bind mounts. It
# runs either directly (when this script is invoked as root) or inside a
# throwaway root container of the image (when Docker is available). sudo is
# never used.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

IMAGE='paseo-agents:latest'
SERVICE='paseo'
CONTAINER='paseo'
HOST_PORT=6767
HEALTH_TIMEOUT=180

log()  { printf '[run] %s\n' "$*"; }
warn() { printf '[run] WARN: %s\n' "$*" >&2; }
err()  { printf '[run] ERROR: %s\n' "$*" >&2; }

if ! command -v docker >/dev/null 2>&1; then
  err 'docker is not in PATH'
  exit 1
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  err "neither 'docker compose' nor 'docker-compose' is available"
  exit 1
fi

log 'creating ./paseo-home and ./workspace if needed'
mkdir -p paseo-home workspace

image_exists() { docker image inspect "${IMAGE}" >/dev/null 2>&1; }

chown_via_container() {
  log 'fixing volume ownership to 1000:1000 via a one-shot root container'
  # --user 0 is required: the image's last USER is 1000:1000, so without this
  # the helper itself runs as paseo and chown fails with EPERM.
  docker run --rm \
    --user 0 \
    -v "${PWD}/paseo-home:/home/paseo" \
    -v "${PWD}/workspace:/home/paseo/workspace" \
    --entrypoint /bin/sh \
    "${IMAGE}" -c 'chown -R 1000:1000 /home/paseo'
}

if [ "$(id -u)" -eq 0 ]; then
  log 'host user is root: chowning the bind mounts directly'
  chown -R 1000:1000 paseo-home workspace
elif image_exists; then
  chown_via_container
else
  # First run: the helper container needs an image to exist. Building is cheap
  # here because the following `up --build` reuses every layer.
  log "image ${IMAGE} does not exist yet, building it before the ownership fix"
  "${COMPOSE[@]}" build
  chown_via_container
fi

log 'starting the stack'
"${COMPOSE[@]}" up -d --build

log "waiting for ${CONTAINER} to report healthy (up to ${HEALTH_TIMEOUT}s)"
deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
status='unknown'
while :; do
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "${CONTAINER}" 2>/dev/null || printf 'missing')"
  case "${status}" in
    healthy)
      break
      ;;
    unhealthy)
      err 'container reports unhealthy, last 50 log lines:'
      docker logs --tail 50 "${CONTAINER}" || true
      exit 1
      ;;
    missing)
      err "container ${CONTAINER} does not exist, did the build fail?"
      "${COMPOSE[@]}" ps || true
      exit 1
      ;;
  esac
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    err "timed out after ${HEALTH_TIMEOUT}s waiting for health (last status: ${status}), last 50 log lines:"
    docker logs --tail 50 "${CONTAINER}" || true
    exit 1
  fi
  sleep 2
done

host_ip="$(hostname -I 2>/dev/null | awk '{print $1}')" || host_ip=''
if [ -z "${host_ip}" ]; then
  host_ip='127.0.0.1'
fi

printf '\n'
log "Paseo is up:   http://${host_ip}:${HOST_PORT}"
log "on this host:  http://127.0.0.1:${HOST_PORT}"
warn 'this daemon has NO password: anything that can reach that port controls it'
printf '\n'
log 'log into an agent CLI (credentials persist in ./paseo-home):'
log '  docker exec -it -u 1000 paseo claude'
log '  docker exec -it -u 1000 paseo codex'
log '  docker exec -it -u 1000 paseo copilot'
log '  docker exec -it -u 1000 paseo dsh'
printf '\n'
log 'plugins install in the background on first start, watch them with:'
log "  ${COMPOSE[*]} logs -f ${SERVICE}"
