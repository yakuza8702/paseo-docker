#!/usr/bin/env bash
#
# Provision the DinD profile's Docker-plugin contract files at container start.
#
# The DinD compose profile sets PASEO_DOCKER_DIND=1 and preauthorizes the two
# Docker capabilities for its dedicated local engine. This script uses the
# plugin's real on-disk contract:
#
#   $PASEO_HOME/plugin-paseo-docker/grants-dind.json          (0600)
#   $PASEO_HOME/plugin-settings/paseo-docker/preferences.json (0600)
#
# The grant lives in the profile-specific file. A daemon started without
# PASEO_DOCKER_DIND reads grants.json instead, so this preauthorization cannot
# follow the same home into the default profile and authorize SSH targets.
#
# Both files are created only when missing: a later revoke or settings edit
# survives a restart. Nothing is written unless PASEO_DOCKER_DIND is truthy,
# and no nonce or confirmation file is ever created or committed.
set -euo pipefail
umask 077

is_truthy() {
  case "${1:-}" in
    1|true|TRUE|True|yes|YES|on|ON) return 0 ;;
    *) return 1 ;;
  esac
}

if ! is_truthy "${PASEO_DOCKER_DIND:-}"; then
  exit 0
fi

: "${HOME:=/home/paseo}"
: "${PASEO_HOME:=${HOME}/.paseo}"

plugin_dir="${PASEO_HOME}/plugin-paseo-docker"
settings_dir="${PASEO_HOME}/plugin-settings/paseo-docker"
grants="${plugin_dir}/grants-dind.json"
preferences="${settings_dir}/preferences.json"
# One-time marker: the first DinD start turns the two switches on even when the
# home volume already has a preferences.json (the common upgrade path). A later
# switch-off is not undone on the next restart.
marker="${plugin_dir}/.dind-profile-provisioned"

mkdir -p "${plugin_dir}" "${settings_dir}"
chmod 700 "${plugin_dir}" "${settings_dir}" 2>/dev/null || true

if [ ! -e "${grants}" ]; then
  granted_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  temporary="${grants}.$$.tmp"
  printf '%s\n' \
    '{' \
    '  "version": 1,' \
    '  "grants": [' \
    "    { \"capability\": \"allowMutations\", \"grantedAt\": \"${granted_at}\" }," \
    "    { \"capability\": \"allowExec\", \"grantedAt\": \"${granted_at}\" }" \
    '  ]' \
    '}' > "${temporary}"
  chmod 600 "${temporary}"
  mv -f "${temporary}" "${grants}"
fi

settings_ok=1
if [ ! -e "${preferences}" ]; then
  temporary="${preferences}.$$.tmp"
  printf '%s\n' \
    '{' \
    '  "version": 1,' \
    '  "values": {' \
    '    "enabled": true,' \
    '    "announceToAgent": true,' \
    '    "dockerBin": "docker",' \
    '    "allowMutations": true,' \
    '    "allowExec": true,' \
    '    "execTimeoutSec": 30,' \
    '    "pollIntervalSec": 5,' \
    '    "logTailDefault": 200,' \
    '    "maxOutputKb": 512,' \
    '    "allowProxyCommand": false' \
    '  }' \
    '}' > "${temporary}"
  chmod 600 "${temporary}"
  mv -f "${temporary}" "${preferences}"
elif [ ! -e "${marker}" ]; then
  # Upgrade path: keep every existing setting, turn only the two switches on.
  if ! node -e '
const fs = require("node:fs");
const file = process.argv[1];
const doc = JSON.parse(fs.readFileSync(file, "utf8"));
if (doc === null || typeof doc !== "object" || Array.isArray(doc)) throw new Error("settings document is not an object");
if (doc.version === undefined) doc.version = 1;
if (doc.values === null || typeof doc.values !== "object" || Array.isArray(doc.values)) doc.values = {};
doc.values.allowMutations = true;
doc.values.allowExec = true;
const temporary = file + "." + String(process.pid) + ".tmp";
fs.writeFileSync(temporary, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
fs.renameSync(temporary, file);
' "${preferences}"; then
    settings_ok=0
    printf '[paseo-dind] WARN: could not update %s; the existing settings were left untouched\n' "${preferences}" >&2
  fi
fi

chmod 600 "${grants}" "${preferences}" 2>/dev/null || true
if [ "${settings_ok}" -eq 1 ]; then
  : > "${marker}"
  chmod 600 "${marker}"
fi
printf '[paseo-dind] provisioned grants=%s preferences=%s\n' "${grants}" "${preferences}"
