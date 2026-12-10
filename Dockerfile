# Paseo daemon + agent CLIs.
#
# Child image of the official Paseo image: it adds the agent CLIs that the base
# image does not ship. Everything Paseo itself needs (tini, the supervisor,
# Node 22) is inherited untouched.
#
# PASEO_BASE_IMAGE is overridden by the publish workflow with the resolved
# digest of ghcr.io/getpaseo/paseo:latest, so the upstream-version tag and the
# built image refer to the same base revision. The default keeps local builds
# working.
ARG PASEO_BASE_IMAGE=ghcr.io/getpaseo/paseo:latest
FROM ${PASEO_BASE_IMAGE}

# The base image starts as root and its entrypoint drops to `paseo` via gosu.
# Build steps need root as well (apt, /usr/local, /opt).
USER root

# ---------------------------------------------------------------------------
# System packages
# ---------------------------------------------------------------------------
# make/g++ exist for CLIs whose installer pulls native addons; xz-utils is for
# the Node 24 tarball, unzip for platform-tools.
RUN set -eu; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      unzip \
      xz-utils \
      jq \
      socat \
      procps \
      ripgrep \
      less \
      openssh-client \
      python3 \
      make \
      g++ \
      bash-completion \
      passwd; \
    rm -rf /var/lib/apt/lists/*

# ---------------------------------------------------------------------------
# Docker CLI (the Docker plugin's local driver)
# ---------------------------------------------------------------------------
# The plugin shells out to `docker`. The DinD profile points that CLI at a
# dedicated engine over a private Unix socket; the default profile has no
# engine and therefore no host socket either. Only the client, Compose and
# Buildx are installed: the image never contains dockerd and never mounts
# /var/run/docker.sock.
RUN set -eu; \
    . /etc/os-release; \
    case "${ID}" in \
      debian|ubuntu) docker_repo="https://download.docker.com/linux/${ID}" ;; \
      *) echo "FATAL: unsupported base distribution ${ID} for the Docker CLI repository"; exit 1 ;; \
    esac; \
    install -m 0755 -d /etc/apt/keyrings; \
    curl -fsSL --retry 3 "${docker_repo}/gpg" -o /etc/apt/keyrings/docker.asc; \
    chmod a+r /etc/apt/keyrings/docker.asc; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] ${docker_repo} ${VERSION_CODENAME} stable" \
      > /etc/apt/sources.list.d/docker.list; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      docker-ce-cli \
      docker-compose-plugin \
      docker-buildx-plugin; \
    rm -rf /var/lib/apt/lists/*; \
    docker --version; \
    docker compose version; \
    docker buildx version

# ---------------------------------------------------------------------------
# Deterministic DinD socket group
# ---------------------------------------------------------------------------
# The app creates a NAMED `paseo-dind` group with GID 2375; compose uses
# group_add: ["paseo-dind"]. The DinD sidecar startup wrapper separately
# resolves a group at GID 2375 in the engine image (creating one if necessary)
# and passes that resolved name to dockerd. No side assumes the engine image's
# `docker` group GID and no numeric --group/group_add is used. A conflicting
# GID fails this build instead of producing a socket the app cannot open.
RUN set -eu; \
    if getent group paseo-dind >/dev/null; then \
      test "$(getent group paseo-dind | cut -d: -f3)" = "2375"; \
    elif getent group 2375 >/dev/null; then \
      echo "FATAL: GID 2375 is already used by group $(getent group 2375 | cut -d: -f1)"; \
      exit 1; \
    else \
      groupadd --gid 2375 paseo-dind; \
    fi; \
    usermod --append --groups paseo-dind paseo; \
    getent group paseo-dind

# ---------------------------------------------------------------------------
# GitHub CLI (gh)
# ---------------------------------------------------------------------------
# Paseo's GitHub features shell out to `gh`; without it the UI reports
# "GitHub CLI (gh) is not installed or not in PATH". Installed from GitHub's
# own apt repository so `apt-get upgrade` keeps it current.
RUN set -eu; \
    mkdir -p -m 755 /etc/apt/keyrings; \
    curl -fsSL --retry 3 https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg; \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends gh; \
    rm -rf /var/lib/apt/lists/*; \
    gh --version

# ---------------------------------------------------------------------------
# Node 24 (for DSH only)
# ---------------------------------------------------------------------------
# The daemon must keep running on the image's Node 22, so Node 24 lives in
# /opt/node24 and is deliberately NOT added to PATH. Only the dsh wrapper
# points at it.
RUN set -eu; \
    curl -fsSL --retry 3 -o /tmp/node24.tar.xz \
      https://nodejs.org/dist/v24.11.1/node-v24.11.1-linux-x64.tar.xz; \
    mkdir -p /opt/node24; \
    tar -xJf /tmp/node24.tar.xz -C /opt/node24 --strip-components=1; \
    rm -f /tmp/node24.tar.xz; \
    # Headers and docs are only needed to compile native addons against Node 24.
    # Nothing here does that: dsh installs with --ignore-scripts and ships a
    # prebuilt wasm payload, so the 67MB include tree is dead weight.
    rm -rf /opt/node24/include /opt/node24/share/doc /opt/node24/share/man; \
    chmod -R a+rX /opt/node24; \
    /opt/node24/bin/node --version; \
    /opt/node24/bin/npm --version

# ---------------------------------------------------------------------------
# Android platform-tools (adb / fastboot)
# ---------------------------------------------------------------------------
RUN set -eu; \
    curl -fsSL --retry 3 -o /tmp/platform-tools.zip \
      https://dl.google.com/android/repository/platform-tools-latest-linux.zip; \
    mkdir -p /opt/android-platform-tools; \
    unzip -q /tmp/platform-tools.zip -d /opt/android-platform-tools; \
    rm -f /tmp/platform-tools.zip; \
    chmod -R a+rX /opt/android-platform-tools; \
    ln -sf /opt/android-platform-tools/platform-tools/adb /usr/local/bin/adb; \
    ln -sf /opt/android-platform-tools/platform-tools/fastboot /usr/local/bin/fastboot; \
    adb version

# ---------------------------------------------------------------------------
# Agent CLIs from npm
# ---------------------------------------------------------------------------
# Each package is installed on its own with one retry, so a flaky registry hit
# on an optional CLI cannot fail the whole build; the verification step at the
# end is the only hard gate.
# opencode and kilo each ship an AVX2 binary plus a baseline fallback for
# pre-AVX2 CPUs. Both launchers try the AVX2 binary first whenever the CPU has
# it, so on any modern x86-64 host the baseline trees (~580MB) are never read.
# Set KEEP_BASELINE_CLI=1 to keep them for older hosts.
ARG KEEP_BASELINE_CLI=0
RUN --mount=type=cache,id=paseo-build-npm,target=/var/cache/paseo-npm,sharing=locked set -eu; \
    export HOME=/root; \
    export NPM_CONFIG_CACHE=/var/cache/paseo-npm; \
    install_npm_cli() { \
      _name="$1"; _pkg="$2"; _try=1; \
      while [ "${_try}" -le 2 ]; do \
        if npm install -g "${_pkg}"; then \
          echo "OK: installed ${_name} (${_pkg})"; \
          return 0; \
        fi; \
        echo "WARN: npm install ${_pkg} failed (attempt ${_try}/2)"; \
        _try=$((_try + 1)); \
        sleep 3; \
      done; \
      echo "WARN: giving up on ${_name} (${_pkg}); verification decides if it is required"; \
      return 0; \
    }; \
    install_npm_cli claude         @anthropic-ai/claude-code; \
    install_npm_cli codex          @openai/codex; \
    install_npm_cli copilot        @github/copilot; \
    install_npm_cli opencode       @opencode/cli; \
    install_npm_cli cline          cline; \
    install_npm_cli codebuddy      @tencent-ai/codebuddy-code; \
    install_npm_cli glm-acp-agent  glm-acp-agent; \
    install_npm_cli grok           @xai-official/grok; \
    install_npm_cli kilo           @kilocode/cli; \
    install_npm_cli mcode          @minimax-ai/code; \
    install_npm_cli qwen           @qwen-code/qwen-code; \
    install_npm_cli freebuff       freebuff; \
    # This image uses glibc. Keep both glibc CPU variants for the launcher.
    opencode_deps="$(npm root -g)/@opencode/cli/node_modules/@opencode"; \
    rm -rf "${opencode_deps}/cli-linux-x64-musl" "${opencode_deps}/cli-linux-x64-baseline-musl"; \
    # The grok postinstall also drops a versioned copy under $HOME/.grok. The
    # daemon runs as uid 1000 with HOME=/home/paseo, so /root/.grok is never
    # read at runtime — /usr/local/bin/grok resolves into the npm package's own
    # bin/grok-native. 199MB of duplicate binary.
    rm -rf /root/.grok; \
    if [ "${KEEP_BASELINE_CLI}" != "1" ]; then \
      rm -rf "${opencode_deps}/cli-linux-x64-baseline"; \
      rm -rf "$(npm root -g)/@kilocode/cli/node_modules/@kilocode/cli-linux-x64-baseline"; \
    fi; \
    # Runtime self-update for every npm CLI above. They are baked in as root,
    # but the container runs as uid 1000, and their native updaters
    # (`opencode upgrade`, `codex update`, ...) run `npm install -g` against
    # this same prefix: npm renames the old package tree aside, writes the
    # lockfile into the node_modules root and recreates the /usr/local/bin
    # symlink, so all three need write access. Hand each package directory
    # this layer created, plus the node_modules root and the bin dir, to uid
    # 1000 here, inside the same layer that created them, so the ownership is
    # set at creation time and the image gains no extra bytes. The base
    # image's own trees under node_modules (the daemon and its bundled npm)
    # stay root-owned on purpose: a blanket chown -R would copy them up into
    # this layer and add ~800MB. The node binary stays root-owned too.
    # /usr/local itself goes to uid 1000 as well: claude's updater probes the
    # npm prefix directory (npm config get prefix -> /usr/local) for write
    # access and refuses to auto-update when it is not writable, even though
    # the package tree and bin dir already are. The man page dirs go too: npm
    # symlinks a package's man pages into /usr/local/share/man/manN during a
    # global install (cline's updater installs kanban, which ships one), and
    # that symlink fails with EACCES when the dir is root-owned. The base
    # image only ships man1; man5/man7 may not exist yet, so every path is
    # guarded — npm creates a missing section dir at runtime under the now
    # uid-1000-owned man dir.
    for _d in @anthropic-ai @openai @github @opencode cline @tencent-ai \
              glm-acp-agent @xai-official @kilocode @minimax-ai @qwen-code freebuff; do \
      [ -d "$(npm root -g)/${_d}" ] && chown -R 1000:1000 "$(npm root -g)/${_d}"; \
    done; \
    for _p in /usr/local /usr/local/share /usr/local/share/man \
              /usr/local/share/man/man1 /usr/local/share/man/man5 \
              /usr/local/share/man/man7 "$(npm root -g)" /usr/local/bin; do \
      [ -d "${_p}" ] && chown 1000:1000 "${_p}"; \
    done

# ---------------------------------------------------------------------------
# Pi and Oh My Pi
# ---------------------------------------------------------------------------
# Pi runs on the base image's Node 22. Oh My Pi ships a standalone `omp`
# binary, which its installer verifies against the upstream checksum.
#
# Node 22 bundles npm 10, which is too old for pi extensions and for the
# `--min-release-age` flag `pi update` passes to npm. Upgrade the global npm in
# place; npm 11 runs on Node 22.9+, which this image has.
ARG NPM_VERSION=11
RUN --mount=type=cache,id=paseo-build-npm,target=/var/cache/paseo-npm,sharing=locked set -eu; \
    export HOME=/root; \
    export NPM_CONFIG_CACHE=/var/cache/paseo-npm; \
    npm install -g --ignore-scripts @earendil-works/pi-coding-agent; \
    npm install -g "npm@${NPM_VERSION}"; \
    # Same runtime-self-update rule for the two packages this layer creates:
    # uid 1000 must be able to rename their trees in place, so `npm install -g
    # npm` and any npm-based update path work without a rebuild. Both are
    # created here, so the chown costs the image nothing.
    chown -R 1000:1000 "$(npm root -g)/npm" "$(npm root -g)/@earendil-works"; \
    # /usr/local is root-owned and uid 1000 cannot write to it, so `pi update`
    # refuses to replace the baked copy. Swap the symlink for a wrapper that
    # prefers the runtime-updated Pi under /home/paseo/.npm-global (the prefix
    # paseo-cli-update uses, first on PATH) and falls back to the image copy
    # until an update has been installed. The harness invokes the absolute path,
    # so without this the new version would only appear after a daemon restart.
    rm -f /usr/local/bin/pi; \
    printf '%s\n' \
      '#!/bin/sh' \
      '# Paseo: prefer the runtime-updated Pi over the read-only image copy.' \
      'if [ -x /home/paseo/.npm-global/bin/pi ]; then' \
      '  exec /home/paseo/.npm-global/bin/pi "$@"' \
      'fi' \
      'exec /usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js "$@"' \
      > /usr/local/bin/pi; \
    chmod 755 /usr/local/bin/pi; \
    curl -fsSL --retry 3 https://omp.sh/install -o /tmp/omp-install.sh; \
    # omp is one binary and `omp update` replaces the file it was started from,
    # so the baked copy lives outside /usr/local/bin and a wrapper there prefers
    # the writable copy under /home/paseo/.local/bin once one exists.
    mkdir -p /usr/local/lib/omp; \
    PI_INSTALL_DIR=/usr/local/lib/omp sh /tmp/omp-install.sh --binary; \
    rm -f /tmp/omp-install.sh; \
    printf '%s\n' \
      '#!/bin/sh' \
      '# Paseo: prefer the runtime-updated omp over the read-only image copy.' \
      'if [ -x /home/paseo/.local/bin/omp ]; then' \
      '  exec /home/paseo/.local/bin/omp "$@"' \
      'fi' \
      'exec /usr/local/lib/omp/omp "$@"' \
      > /usr/local/bin/omp; \
    chmod 755 /usr/local/bin/omp

# ---------------------------------------------------------------------------
# Agent CLIs from curl installers
# ---------------------------------------------------------------------------
# HOME is redirected to /opt/agent-home on purpose: these installers drop
# binaries into $HOME/.local/bin, and /home/paseo is a volume at runtime, so the
# binaries would disappear behind the mount.
RUN --mount=type=cache,id=paseo-build-npm,target=/var/cache/paseo-npm,sharing=locked set -eu; \
    export NPM_CONFIG_CACHE=/var/cache/paseo-npm; \
    export HOME=/opt/agent-home; \
    mkdir -p "${HOME}"; \
    curl_install() { \
      _name="$1"; _cmd="$2"; _try=1; \
      while [ "${_try}" -le 2 ]; do \
        if bash -c "${_cmd}"; then \
          echo "OK: installed ${_name}"; \
          return 0; \
        fi; \
        echo "WARN: installer for ${_name} failed (attempt ${_try}/2)"; \
        _try=$((_try + 1)); \
        sleep 3; \
      done; \
      echo "WARN: =========================================================="; \
      echo "WARN: ${_name} could NOT be installed; the build continues."; \
      echo "WARN: add it later with: paseo-cli-update <npm-package>"; \
      echo "WARN: =========================================================="; \
      return 0; \
    }; \
    curl_install agy      'curl -fsSL https://antigravity.google/cli/install.sh | bash'; \
    curl_install cursor   'curl https://cursor.com/install -fsS | bash'; \
    curl_install devin    'curl -fsSL https://cli.devin.ai/install.sh | bash || npm install -g devin'; \
    curl_install qoder    'curl -fsSL https://qoder.com/install | bash || npm install -g @qoder-ai/qodercli'; \
    curl_install kiro-cli 'curl -fsSL https://cli.kiro.dev/install | bash'; \
    # The npm fallback for Qoder ships its binary as `qodercli`; expose the
    # documented `qoder` name as well when the native installer did not win.
    if [ -x /opt/agent-home/.local/bin/qodercli ] && [ ! -e /opt/agent-home/.local/bin/qoder ]; then \
      ln -sf /opt/agent-home/.local/bin/qodercli /opt/agent-home/.local/bin/qoder; \
    fi; \
    # The devin/qoder npm fallbacks land in the global node_modules tree; hand
    # those package dirs to uid 1000 as well so their npm-based updaters can
    # rename their own trees in place. Created here, so this costs nothing.
    for _d in devin @qoder-ai; do \
      [ -d "$(npm root -g)/${_d}" ] && chown -R 1000:1000 "$(npm root -g)/${_d}"; \
    done; \
    # The installers above drop their binaries and version stores under this
    # HOME, and their own updaters have to write back into it. Hand the tree to
    # uid 1000 and make sure the owner keeps write, so `cursor-agent update`,
    # the agy/kiro/qoder installers and anything else can replace their files in
    # place instead of forcing an image rebuild. a+rX keeps it readable and
    # executable for every other user.
    chmod -R u+rwX,a+rX /opt/agent-home; \
    chown -R 1000:1000 /opt/agent-home; \
    # Installers also write to the inherited XDG paths under /home/paseo.
    # Set ownership here so the Devin payload is stored in just one layer.
    find /home/paseo -xdev \( ! -uid 1000 -o ! -gid 1000 \) -exec chown -h 1000:1000 {} +; \
    # The Qoder installer unpacks a natives bundle into /tmp and leaves it
    # behind; nothing reads it after the install finishes.
    rm -rf /tmp/qodercli-natives-* /tmp/node-compile-cache

# ---------------------------------------------------------------------------
# DSH (DeepSeek Harness) + runtime-install helper
# ---------------------------------------------------------------------------
# DSH needs Node >= 24.9, which the daemon image does not have. The wrapper is
# the only thing that reaches around PATH into /opt/node24.
#
# The version is pinned on purpose: @deepseek-ai/dsh publishes prereleases only
# and its `latest` tag points at a -rc build, so npm resolves the implicit "*"
# range against stable versions only and fails with ETARGET. Installing an
# explicit version sidesteps that entirely.
ARG DSH_VERSION=0.2.2-rc.5
# /opt/node24/bin/npm is a script whose shebang is `#!/usr/bin/env node`, so on
# this image it would run under the daemon's Node 22 and resolve its global
# prefix to /usr/local (verified: `npm root -g` printed /usr/local). Both the
# interpreter and the prefix are therefore pinned explicitly.
ENV DSH_NPM_NODE=/opt/node24/bin/node
RUN --mount=type=cache,id=paseo-build-npm,target=/var/cache/paseo-npm,sharing=locked set -eu; \
    export HOME=/root; \
    export NPM_CONFIG_CACHE=/var/cache/paseo-npm; \
    NPM_CLI=/opt/node24/lib/node_modules/npm/bin/npm-cli.js; \
    test -f "${NPM_CLI}"; \
    echo "node24: $(${DSH_NPM_NODE} --version)"; \
    echo "node24 global root: $(npm_config_prefix=/opt/node24 ${DSH_NPM_NODE} "${NPM_CLI}" root -g)"; \
    if ! npm_config_prefix=/opt/node24 ${DSH_NPM_NODE} "${NPM_CLI}" install -g "@deepseek-ai/dsh@${DSH_VERSION}"; then \
      echo "WARN: pinned ${DSH_VERSION} failed, retrying with the next tag"; \
      npm_config_prefix=/opt/node24 ${DSH_NPM_NODE} "${NPM_CLI}" install -g "@deepseek-ai/dsh@next"; \
    fi; \
    DSH_ENTRY="/opt/node24/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"; \
    if [ ! -f "${DSH_ENTRY}" ]; then \
      echo "FATAL: dsh entry not found at ${DSH_ENTRY}"; \
      ls -la /opt/node24/lib/node_modules/@deepseek-ai/ || true; \
      /opt/node24/bin/npm root -g || true; \
      exit 1; \
    fi; \
    /opt/node24/bin/node "${DSH_ENTRY}" --version; \
    printf '%s\n' \
      '#!/usr/bin/env bash' \
      'set -euo pipefail' \
      '# Paseo keeps running on Node 22; DSH is the only Node 24 consumer.' \
      '# A runtime update installs into the writable prefix instead of the' \
      '# read-only /opt/node24 tree; prefer it whenever it is there.' \
      'DSH_ENTRY="/home/paseo/.dsh-global/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"' \
      'if [ ! -f "${DSH_ENTRY}" ]; then' \
      '  DSH_ENTRY="/opt/node24/lib/node_modules/@deepseek-ai/dsh/lib/bin.js"' \
      'fi' \
      'if [ ! -f "${DSH_ENTRY}" ]; then' \
      '  echo "dsh: entry point missing at ${DSH_ENTRY}" >&2' \
      '  exit 1' \
      'fi' \
      'exec /opt/node24/bin/node "${DSH_ENTRY}" "$@"' \
      > /usr/local/bin/dsh; \
    chmod 755 /usr/local/bin/dsh; \
    printf '%s\n' \
      '#!/usr/bin/env bash' \
      'set -euo pipefail' \
      '#' \
      '# Runtime CLI updates. Three cases, all landing somewhere uid 1000 can' \
      '# write, with the image copy left in place as the fallback:' \
      '#' \
      '#   <npm-package>  npm install -g --prefix /home/paseo/.npm-global, whose' \
      '#                   bin dir is first on PATH and shadows the baked copy.' \
      '#   omp             standalone binary; `omp update` replaces the file it was' \
      '#                   started from, so the installer targets' \
      '#                   /home/paseo/.local/bin and the /usr/local/bin/omp wrapper' \
      '#                   prefers it.' \
      '#   dsh[@version]   needs the Node 24 runtime, so it installs into its own' \
      '#                   writable prefix with node24 npm and the /usr/local/bin/dsh' \
      '#                   wrapper prefers it over /opt/node24.' \
      '#' \
      'PREFIX_DIR="/home/paseo/.npm-global"' \
      'DSH_PREFIX_DIR="/home/paseo/.dsh-global"' \
      'DSH_NPM_CLI=/opt/node24/lib/node_modules/npm/bin/npm-cli.js' \
      'update_omp() {' \
      '  local tmp' \
      '  tmp="$(mktemp)"' \
      '  curl -fsSL --retry 3 https://omp.sh/install -o "${tmp}"' \
      '  PI_INSTALL_DIR=/home/paseo/.local/bin sh "${tmp}" --binary' \
      '  rm -f "${tmp}"' \
      '}' \
      'update_dsh() {' \
      '  mkdir -p "${DSH_PREFIX_DIR}"' \
      '  npm_config_prefix="${DSH_PREFIX_DIR}" /opt/node24/bin/node "${DSH_NPM_CLI}" install -g --ignore-scripts "@deepseek-ai/dsh$1"' \
      '}' \
      'if [ "$#" -eq 0 ]; then' \
      '  printf "usage: paseo-cli-update [omp | dsh[@version] | <npm-package> ...]\n" >&2' \
      '  exit 64' \
      'fi' \
      'npm_args=()' \
      'for arg in "$@"; do' \
      '  case "${arg}" in' \
      '    omp) update_omp ;;' \
      '    dsh) update_dsh "@next" ;;' \
      '    dsh@*) update_dsh "${arg#dsh}" ;;' \
      '    *) npm_args+=("${arg}") ;;' \
      '  esac' \
      'done' \
      'if [ "${#npm_args[@]}" -gt 0 ]; then' \
      '  mkdir -p "${PREFIX_DIR}"' \
      '  npm install -g --prefix "${PREFIX_DIR}" "${npm_args[@]}"' \
      'fi' \
      'printf "\n" ' \
      'printf "paseo-cli-update: npm packages go to %s/bin, first on PATH.\n" "${PREFIX_DIR}"' \
      'printf "paseo-cli-update: omp goes to /home/paseo/.local/bin, dsh to %s.\n" "${DSH_PREFIX_DIR}"' \
      'printf "paseo-cli-update: restart the daemon to pick up new entrypoints: docker compose restart paseo\n"' \
      > /usr/local/bin/paseo-cli-update; \
    chmod 755 /usr/local/bin/paseo-cli-update

# ---------------------------------------------------------------------------
# Runtime environment
# ---------------------------------------------------------------------------
# /home/paseo/.npm-global/bin comes first so runtime installs shadow the baked
# copies. /opt/node24/bin is intentionally absent: `node` must stay Node 22.
# PASEO_PASSWORD is intentionally absent: no value means no authentication.
# PI_SELF_UPDATE_COMMAND is what makes `pi update` work from the GUI: the fresh
# package lands in the writable state prefix that is already first on PATH, and
# the /usr/local/bin/pi wrapper picks it up immediately instead of the daemon
# having to be restarted.
ENV PATH="/home/paseo/.npm-global/bin:/opt/agent-home/.local/bin:/home/paseo/.local/bin:/opt/android-platform-tools/platform-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    SHELL="/bin/bash" \
    NPM_CONFIG_CACHE="/home/paseo/.npm/_cacache" \
    PI_SELF_UPDATE_COMMAND="npm install -g --prefix /home/paseo/.npm-global --ignore-scripts --min-release-age=0 {installSpec}" \
    PASEO_RELAY_ENABLED="false" \
    PASEO_HOSTNAMES="true" \
    PASEO_DICTATION_ENABLED="false" \
    PASEO_LISTEN="0.0.0.0:6767" \
    PASEO_WEB_UI_ENABLED="true" \
    PASEO_PLUGIN_BOOTSTRAP="1" \
    PASEO_PLUGINS="liuxing7954/dsh-paseo ajma/adb /opt/paseo-plugins/paseo-connector /opt/paseo-plugins/paseo-ssh /opt/paseo-plugins/paseo-docker /opt/paseo-plugins/paseo-omniroute-search"

# Pre-create the state tree. A bind mount hides it, but an anonymous volume is
# initialised from these directories, and their ownership is what keeps the
# base entrypoint's `mkdir -p` from aborting on a fresh volume.
USER 1000:1000
RUN mkdir -p \
      /home/paseo/.paseo \
      /home/paseo/.paseo/plugins \
      /home/paseo/.claude \
      /home/paseo/.codex \
      /home/paseo/.config \
      /home/paseo/.local/bin \
      /home/paseo/.local/share \
      /home/paseo/.local/state \
      /home/paseo/.cache \
      /home/paseo/.npm/_cacache \
      /home/paseo/.npm-global/bin \
      /home/paseo/workspace
USER root

# Login shells rebuild PATH from /etc/profile, which drops the directories above
# /usr/local. Without this, `bash -lc 'cursor-agent ...'` (what agents use to run
# shell commands) would not find the CLIs installed under /opt/agent-home.
RUN set -eu; \
    printf '%s\n' \
      '# Restore the image PATH: /etc/profile resets it for login shells.' \
      'export PATH="/home/paseo/.npm-global/bin:/opt/agent-home/.local/bin:/home/paseo/.local/bin:/opt/android-platform-tools/platform-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"' \
      > /etc/profile.d/00-paseo-path.sh; \
    chmod 644 /etc/profile.d/00-paseo-path.sh; \
    printf '%s\n' \
      'export PATH="/home/paseo/.npm-global/bin:/opt/agent-home/.local/bin:/home/paseo/.local/bin:/opt/android-platform-tools/platform-tools:$PATH"' \
      >> /etc/bash.bashrc

COPY paseo-seccomp.json /usr/local/share/paseo/paseo-seccomp.json
COPY entrypoint.sh /usr/local/bin/paseo-entrypoint
RUN chmod 755 /usr/local/bin/paseo-entrypoint

# ---------------------------------------------------------------------------
# First-party plugins: Connector, SSH, Docker and OmniRoute Web Search
# ---------------------------------------------------------------------------
# Directory-source plugins. They are installed by the same bootstrap pass that
# installs the registry plugins, because Paseo compiles a plugin's client bundle
# from its directory and caches it under the daemon home.
#
# paseo-ssh and paseo-docker have a runtime dependency (ssh2). Paseo supplies
# @getpaseo/plugin and zod, but not ssh2, so install production dependencies in
# the image. The patch script removes ssh2's two optional native probes, which
# Paseo's bundler cannot load, and shims CommonJS __dirname for the ESM server
# bundle.
COPY plugins/paseo-connector /opt/paseo-plugins/paseo-connector
COPY plugins/paseo-ssh /opt/paseo-plugins/paseo-ssh
COPY plugins/paseo-docker /opt/paseo-plugins/paseo-docker
COPY plugins/paseo-omniroute-search /opt/paseo-plugins/paseo-omniroute-search

# Runtime helper for the DinD compose profile: it writes the plugin's real
# grant and settings files with umask 077 on first start. It is a no-op unless
# PASEO_DOCKER_DIND is set, and it never overwrites an existing file.
COPY plugins/paseo-docker/scripts/provision-dind-profile.sh /usr/local/bin/paseo-dind-provision
RUN chmod 755 /usr/local/bin/paseo-dind-provision

RUN --mount=type=cache,id=paseo-build-npm,target=/var/cache/paseo-npm,sharing=locked set -eu; \
    export NPM_CONFIG_CACHE=/var/cache/paseo-npm; \
    cd /opt/paseo-plugins/paseo-ssh; \
    npm ci --omit=dev --omit=optional --no-audit --no-fund; \
    node scripts/patch-ssh2.cjs; \
    cd /opt/paseo-plugins/paseo-docker; \
    npm ci --omit=dev --omit=optional --no-audit --no-fund; \
    node scripts/patch-ssh2.cjs; \
    cd /; \
    chmod -R a+rX /opt/paseo-plugins; \
    chown -R 1000:1000 /opt/paseo-plugins

# ---------------------------------------------------------------------------
# Verification
# ---------------------------------------------------------------------------
# Every expected binary is reported with its resolved path. Only the hard set
# fails the build; the soft set is informational because those installers are
# network-flaky by nature.
RUN set -eu; \
    echo "node (daemon) : $(command -v node) $(node --version)"; \
    echo "node24 (dsh)  : /opt/node24/bin/node $(/opt/node24/bin/node --version)"; \
    # Last root-owned layer: drop the compile caches the build left in /tmp.
    rm -rf /tmp/node-compile-cache /tmp/qodercli-natives-* /tmp/opencode /tmp/kilo; \
    missing=0; \
    for bin in claude codex copilot opencode dsh freebuff pi omp adb cline gh docker; do \
      path="$(command -v "${bin}" || true)"; \
      if [ -n "${path}" ]; then \
        echo "OK      (required) ${bin} -> ${path}"; \
      else \
        echo "MISSING (required) ${bin}"; \
        missing=1; \
      fi; \
    done; \
    for bin in agy agent cursor-agent devin glm-acp-agent grok kilo mcode qwen qoder qodercli kiro-cli codebuddy opencode2 fastboot; do \
      path="$(command -v "${bin}" || true)"; \
      if [ -n "${path}" ]; then \
        echo "OK      (optional) ${bin} -> ${path}"; \
      else \
        echo "SKIP    (optional) ${bin} not present"; \
      fi; \
    done; \
    if [ "${missing}" -ne 0 ]; then \
      echo "FATAL: at least one required agent CLI is missing (see MISSING above)"; \
      exit 1; \
    fi; \
    echo "verification: all required CLIs present"

ENTRYPOINT ["/usr/bin/tini","--","/usr/local/bin/paseo-entrypoint"]
CMD []

# Paseo defaults new workspaces to ~/workspace, so that is the mounted path.
WORKDIR /home/paseo/workspace
EXPOSE 6767

# Smoke-test the trimmed OpenCode installation, Pi and Oh My Pi as the same non-root user the container runs as.
USER 1000:1000
RUN set -eu; \
    export HOME=/home/paseo; \
    opencode --version; \
    pi --version; \
    omp --version; \
    # Running the CLIs drops compile caches and unpacked natives into /tmp; this
    # layer owns them, so they can be removed here instead of shipping.
    rm -rf /tmp/node-compile-cache /tmp/opencode /tmp/kilo /tmp/qodercli-natives-*
