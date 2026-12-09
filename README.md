# Paseo + agent CLIs (Docker)

Self-hosted [Paseo](https://paseo.sh) daemon built as a child image of
`ghcr.io/getpaseo/paseo:latest`, with the agent CLIs the base image does not
ship, GitHub CLI, Android platform-tools, and DSH (DeepSeek Harness).

**This stack is passwordless and relay-free.** Anyone who can reach port 6767
controls the daemon: the agents, the CLIs, and every credential stored under
`./paseo-home`. Run it on localhost, a private LAN, or a VPN — never on an
untrusted network.

## Layout

| Path | Contents |
| --- | --- |
| `Dockerfile` | Child image: apt deps, `gh`, Node 24 (for DSH only), platform-tools, CLIs, verification gate |
| `docker-compose.yml` | One service, uid `1000:1000`, two bind mounts, passwordless env |
| `entrypoint.sh` | Permission guard + background plugin bootstrap + signal forwarding |
| `run.sh` | Idempotent launcher: ownership fix, build, start, wait for health |
| `./paseo-home` | Volume: daemon state, agent credentials, plugins, runtime npm prefix |
| `./workspace` | Volume: the code the agents work on, mounted at `/home/paseo/workspace` |

## Build and run

```bash
./run.sh              # chown, build, start, wait for health, print the URL
```

Or by hand:

```bash
mkdir -p paseo-home workspace && chown -R 1000:1000 paseo-home workspace
docker compose up -d --build
docker compose logs -f paseo
```

Re-running `./run.sh` is safe: the `chown` is idempotent, the build is cached,
and the plugin bootstrap is marker-gated.

Open **http://127.0.0.1:6767** (or `http://<host-ip>:6767` from another machine
on the same network).

### Codex sandbox and image updates

Keep `paseo-seccomp.json` beside `docker-compose.yml` on the machine running
Compose. If a containerized manager deploys the stack, both files must be
readable inside that manager. The Dockerfile also packages the same profile at
`/usr/local/share/paseo/paseo-seccomp.json` for reference. Compose reads the
project copy when it creates the Paseo container.

The profile was tested on Linux/amd64 with unprivileged user namespaces enabled.
It permits the namespace and mount operations Codex uses to start bubblewrap.
These permissions apply to all processes in the Paseo container. The example
runs as UID 1000, drops all capabilities, and enables no-new-privileges.

To use the published image, keep both project files from the matching revision
and run these commands from their directory. Set `PASEO_IMAGE` in the project's
`.env` file to persist the image selection across shell sessions.

```bash
export PASEO_IMAGE=ghcr.io/yakuza8702/paseo-docker:latest
docker compose pull paseo
docker compose up -d --no-build paseo
```

## What is installed

Everything below is on `PATH` for the `paseo` user and resolves from a plain
shell as well as a login shell.

### Agent CLIs

| CLI | Binary | Installed via | Login |
| --- | --- | --- | --- |
| Claude Code | `claude` | npm `@anthropic-ai/claude-code` | `claude` → `/login` |
| Codex | `codex` | npm `@openai/codex` | `codex login` |
| GitHub Copilot | `copilot` | npm `@github/copilot` | `copilot` → `/login` |
| OpenCode (v2) | `opencode`, `opencode2` | npm `@opencode/cli` | `opencode` → `/connect` |
| Cline | `cline` | npm `cline` | `cline auth` |
| CodeBuddy | `codebuddy` | npm `@tencent-ai/codebuddy-code` | `codebuddy` first-run sign-in |
| GLM Agent | `glm-acp-agent` | npm `glm-acp-agent` | `glm-acp-agent --setup`, or `Z_AI_API_KEY` |
| Grok | `grok` | npm `@xai-official/grok` | `grok login` (device auth over SSH) |
| Kilo Code | `kilo` | npm `@kilocode/cli` | `kilo auth` |
| MiniMax Code | `mcode` | npm `@minimax-ai/code` | `mcode login` |
| Qwen Code | `qwen` | npm `@qwen-code/qwen-code` | `qwen` first-run OAuth |
| Freebuff | `freebuff` | npm `freebuff` | `freebuff` in-CLI login |
| [Pi](https://pi.dev/) | `pi` | npm `@earendil-works/pi-coding-agent` | `pi` → `/login`, or a provider API key |
| [Oh My Pi](https://omp.sh/) | `omp` | official standalone installer | `omp` → `/login`, or a provider API key |
| Antigravity | `agy` | curl installer | `agy` sign-in |
| Cursor | `agent`, `cursor-agent` | curl installer | `agent login` |
| Devin | `devin` | curl installer | `devin` |
| Qoder | `qoder`, `qodercli` | curl installer, npm fallback | `qoder` sign-in |
| Kiro | `kiro-cli` | curl installer | `kiro-cli` sign-in |
| DSH (DeepSeek Harness) | `dsh` | npm `@deepseek-ai/dsh` on Node 24 | `dsh web`, or `DEEPSEEK_API_KEY` |

### Tooling

| Tool | Binary | Purpose |
| --- | --- | --- |
| GitHub CLI | `gh` | Paseo's GitHub features. Without it the UI reports *"GitHub CLI (gh) is not installed or not in PATH"*. Log in with `gh auth login`. |
| Android platform-tools | `adb`, `fastboot` | Used by the ADB plugin for device pairing and `adb devices`. |
| Paseo CLI | `paseo` | Daemon control, `paseo plugin …`, `paseo daemon …`. |
| Node.js | `node` (v22), `/opt/node24/bin/node` (v24) | Daemon on 22, DSH on 24. |

List the commands available in a login shell:

```bash
docker exec paseo bash -lc '
  for b in claude codex copilot opencode cline codebuddy glm-acp-agent grok \
           kilo mcode qwen freebuff pi omp agy agent devin qoder kiro-cli dsh gh adb; do
    printf "%-14s %s\n" "$b" "$(command -v $b || echo MISSING)"
  done'
```

`claude`, `codex`, `copilot`, `opencode`, `cline`, `freebuff`, `pi`, `omp`, `dsh`,
`adb`, `gh` and `docker` are required by the image build. The build also runs
`pi --version` and `omp --version` as UID 1000.

### Logging in

Every CLI runs as the `paseo` user, so exec into the container as uid 1000:

```bash
docker exec -it -u 1000 paseo claude
docker exec -it -u 1000 paseo gh auth login
docker exec -it -u 1000 paseo pi
docker exec -it -u 1000 paseo omp
```

## Terminal shell

The bundled web terminal uses **bash**. Paseo resolves its default shell from
`env.SHELL || "/bin/sh"`, so the image sets `SHELL=/bin/bash`; without it the
terminal would open `sh` and lose history, completion and prompt niceties.

`/etc/profile.d/00-paseo-path.sh` also restores the image `PATH` for login
shells, because Debian's `/etc/profile` otherwise drops the directories above
`/usr/local` — which is where the curl-installed CLIs live.

## Where credentials persist

Everything lives in `./paseo-home`, which is the container's `/home/paseo`:

| CLI | Credential path |
| --- | --- |
| Claude Code | `paseo-home/.claude/` |
| Codex | `paseo-home/.codex/` |
| Pi | `paseo-home/.pi/agent/` |
| Oh My Pi | `paseo-home/.omp/` |
| Copilot, OpenCode, Cline, Qwen, Grok, Kilo, Qoder, Kiro | `paseo-home/.config/` (XDG) |
| Qoder data, GLM credentials | `paseo-home/.local/` (XDG) |
| Caches | `paseo-home/.cache/` |
| Paseo daemon config and plugins | `paseo-home/.paseo/` |
| Runtime CLI installs | `paseo-home/.npm-global/` |

The volume survives `docker compose down` and image rebuilds. It does **not**
survive `docker compose down -v` or deleting the directory — that directory is
the whole point of this setup, back it up.

## Updating CLIs at runtime

`/usr/local` is not writable by uid 1000, so `npm install -g` inside the
container cannot touch the image. Install into the volume instead:

```bash
docker exec -it -u 1000 paseo paseo-cli-update @anthropic-ai/claude-code
docker exec -it -u 1000 paseo paseo-cli-update @openai/codex @github/copilot
docker exec -it -u 1000 paseo paseo-cli-update --ignore-scripts @earendil-works/pi-coding-agent
```

`paseo-cli-update` runs `npm install -g --prefix /home/paseo/.npm-global`, and
`/home/paseo/.npm-global/bin` is **first** on `PATH`, so the new binary shadows
the one baked into the image. Follow with `docker compose restart paseo` when
the daemon spawns that CLI.

`omp` and `dsh` are not plain npm installs either, and both now update at
runtime through the same command:

```bash
docker exec -it -u 1000 paseo paseo-cli-update omp
docker exec -it -u 1000 paseo paseo-cli-update dsh        # resolves @next
docker exec -it -u 1000 paseo paseo-cli-update dsh@0.2.3-rc.1
```

- `omp` is one binary whose `omp update` replaces the file it was started from.
  The baked copy lives at `/usr/local/lib/omp/omp`; the installer targets
  `/home/paseo/.local/bin` and the `/usr/local/bin/omp` wrapper prefers that
  copy. After the first install `omp update` works on its own as well.
- `dsh` needs the Node 24 runtime, so it installs into its own writable prefix
  `/home/paseo/.dsh-global` using node24's npm, and the `/usr/local/bin/dsh`
  wrapper prefers that entry point over `/opt/node24`.
- The curl-installed CLIs under `/opt/agent-home` (agy, cursor-agent, qoder,
  kiro-cli) own their tree as uid 1000, so their own updaters replace their
  binaries in place; nothing shadows them and no restart is needed.

## Re-enabling the password

The daemon has no separate "auth off" switch: authentication exists only when
`PASEO_PASSWORD` is set, and the value is bcrypt-hashed into
`paseo-home/.paseo/config.json` on startup.

1. Uncomment and edit in `docker-compose.yml`:

   ```yaml
       environment:
         PASEO_PASSWORD: "change-me"
   ```

2. `docker compose up -d` to recreate the container.
3. Remove the line and recreate to go back to a passwordless daemon.

## Config seeding

Before the daemon boots, `entrypoint.sh` makes sure
`paseo-home/.paseo/config.json` exists with the keys the daemon would otherwise
write only after the volume is already populated:

| Key | Value | Why |
| --- | --- | --- |
| `pluginsEnabled` | `true` | Global plugin switch. Without it an installed plugin stays disabled. |
| `daemon.relay.enabled` | `false` | Direct connection only. |
| `daemon.cors.allowedOrigins` | `["https://app.paseo.sh"]` | The web UI is a different origin. |
| `app.baseUrl` | `https://app.paseo.sh` | Same reason. |
| `daemon.listen` | mirrors `PASEO_LISTEN` | The env value still wins at launch. |

The seed merges: unknown keys and existing values survive, and only
`pluginsEnabled`, `daemon.relay.enabled` and `daemon.listen` are forced.

## How the plugins are bootstrapped

The image bootstraps these plugins:

| Plugin | Source | What it adds |
| --- | --- | --- |
| `dsh-paseo` | `liuxing7954/dsh-paseo` | DeepSeek Harness as a native Paseo provider |
| `adb` | `ajma/adb` | Android device management |
| `paseo-connector` | `/opt/paseo-plugins/paseo-connector` | GitHub/Gitea/Cloudflare tools + a **Connector** sidebar page (see below) |
| `paseo-ssh` | `/opt/paseo-plugins/paseo-ssh` | Remote SSH host inventory, terminals, SFTP, tunnels, cluster commands + six `ssh_*` agent tools (see below) |
| `paseo-docker` | `/opt/paseo-plugins/paseo-docker` | Docker Explorer and Docker agent tools |
| `paseo-omniroute-search` | `/opt/paseo-plugins/paseo-omniroute-search` | Web search, page fetch, ranking, and quota tools. Configure the gateway under **Settings → Plugins → OmniRoute Web Search**. |

The Freebuff **terminal plugin** is deliberately not installed — the `freebuff`
CLI itself is present and can be run from any terminal.

Anything else you install later through **Settings → Plugins** or
`paseo plugin add` is written to the same volume and persists across restarts
and rebuilds. `PASEO_PLUGINS` controls which plugins startup installs.

The image ships first-party plugin source under `/opt/paseo-plugins`.
Paseo records installations in `config.json` on the `/home/paseo` volume
at startup. Registry plugins are also downloaded into that volume.

On start, `entrypoint.sh`:

1. waits up to 180s for `http://127.0.0.1:6767/api/health`;
2. reads `paseo plugin ls --json` and, for each entry in `PASEO_PLUGINS`,
   runs `paseo plugin add <source>` only if that plugin ID is absent;
3. skips `paseo plugin enable` when the plugin already reports `running`;
4. records the source list's hash in `paseo-home/.paseo/.plugins-bootstrapped`
   after installation. A changed list, including a new bundled plugin,
   triggers another pass on an existing home volume. Installation failures
   are logged and retried at the next start.

Plugins are installed **after** the daemon is healthy, never with
`paseo plugin update --all`. To force a re-run:

```bash
rm paseo-home/.paseo/.plugins-bootstrapped
docker compose restart paseo
docker compose logs -f paseo        # watch the [paseo-entrypoint] lines
docker exec -u 1000 paseo paseo plugin ls --json
```

## Connector plugin (first-party port)

`plugins/paseo-connector/` is a Paseo plugin. It implements the upstream
connector's **reference-only** model and status page, and makes the tools usable
by **any** agent in Paseo:

| Upstream construct | Paseo construct |
| --- | --- |
| global tool registry | `defineAgentTool` + `agent.open.before` |
| host HTTP routes | `server.handle(<defineRpc>)` |
| credential references | Paseo references, resolved per call |
| sidebar page | `client.addSidebarHeaderItem` + `client.addScreen` |

**The page stores reference names only.** Each provider alias names a credential
reference (`GITHUB_TOKEN`); the value is resolved when a tool or Test connection
needs it. Nothing returns a token, a mask, a length, or a fragment. The card
shows `default → GITHUB_TOKEN`, a resolved badge, `auto-renew on/off` (whether
the refresh reference resolves), and the source layer (`file`, `env`,
`user-env`, `project-env`). The Gitea card also has the Base URL form.

Resolution order:

1. `$PASEO_HOME/.credential.yaml` under `refs:` (default
   `/home/paseo/.paseo/.credential.yaml`)
2. the daemon process environment
3. `.env` in the calling agent's working directory (`project-env`)
4. `$PASEO_HOME/.env` (`user-env`)

Writes are atomic and `0600`; unrelated top-level sections of the YAML document
are preserved. A read error other than `ENOENT` makes a write fail closed rather
than replacing the document with an empty store.

The previous upstream document (`$DSH_HOME/.credentials.yaml`) and the first Paseo
port's `plugin-connector/credentials.json` are copied **once**, only for the
references this connector's aliases, refresh references and client-secret
references actually name. The old files are left untouched. The Paseo document
is authoritative as soon as it exists, so a Logout is not undone by a later
restart or migration pass. If the new document already exists, no legacy source
is read.

**Login opens setup before authorization.** For each provider the panel shows the
saved public Client ID with **Edit**, the exact callback URI and an editable
callback origin. Gitea additionally has a write-only application client-secret
field with **Show/Hide**, **Save secret**, and **Saved — a client secret is
stored.** / **Replace** states. The secret is sent once through its credential
reference, never returned, logged, or echoed. GitHub keeps the device flow;
Cloudflare keeps the public PKCE flow with no client secret.

The callback path is selectable per provider:

- **Legacy** — `/oauth/callback/<provider>`, served by the Paseo app and also
  answered by the listener on port **53682**. Existing v2 installations are
  migrated to this path with their old callback origin materialized (including
  the loopback listener URI when no origin was saved), so their registered OAuth
  apps keep working.
- **API** — `/api/connector/oauth/<provider>/callback`, the upstream-compatible
  path. A listener-only install may use it directly; on a page origin the reverse
  proxy must forward that path to port 53682.
- **Auto** — API path on the listener origin, legacy path when a page or saved
  origin is configured.

On web, the setup panel derives the origin from the current tab, sends it only for
that login attempt, and defaults to the app-served legacy callback because
Paseo's daemon reserves `/api`. Clearing a saved origin therefore returns to the
tab-derived URI; native/no-tab clients fall back to the listener. A saved origin
always wins.

The setup panel displays the exact URI that the authorize request will send, and
the listener and the app callback helper both accept either path. Both callbacks
validate the one-time `state`; a manual visit or a wrong-provider callback does
not change an active login result.

A completed login writes the access token and, when issued, the refresh token
through the two references the alias already names. Logout removes both
references and abandons any pending flow. A 401 triggers one refresh attempt
with the refresh reference and one retry; a plain 403 means the granted scope is
insufficient.

**Agent tools** (attached to every session Paseo opens, whatever the provider):

| Tool | Verbs |
| --- | --- |
| `connector_status` | read: per-alias reference, source, liveness; never a token |
| `connector_repos_list` | read: repositories, most recently pushed first |
| `connector_repo_actions` | read: `prs`, `issues`, `branches`, `actions_logs`, `commits`, `blame`, `pr_files`, `pr_diff`; write: `comment`, `edit_issue`, `pull_comment`, `create_branch`, `run_dispatch`, `run_cancel`, `run_rerun`, `delete_run`, `delete_branch`, `create_tag`, `set_labels`, `add_assignees`, `issue_create`, `issue_state`, `pr_create`, `pr_merge` |
| `connector_file` | read: `read_tree`, `read_file`; write: `put_file` |
| `connector_cloudflare` | read: `zones`, `dns_records`, `waf_rules`, `access_rules`, `zone_settings`, `ddos_overrides`, `analytics`, `security_events`, `botnet_feed`; write: `dns_record_create`, `dns_record_patch`, `dns_record_delete`, `waf_rule_set`, `waf_rule_add`, `waf_rule_patch`, `waf_rule_delete`, `access_rule_create`, `access_rule_patch`, `access_rule_delete`, `zone_setting_edit`, `ddos_override_set` |
| `connector_clone` | clone a private GitHub/Gitea repo into a new workspace-relative directory using a host-bound HTTPS askpass |
| `connector_pull` | fetch an explicit trusted repo URL into a per-attempt ref and fast-forward the current branch only (`--ff-only`) |
| `connector_push` | dry-run by default; pushes a workspace project through a 0600 askpass file, never argv or a remote URL |

Every description still opens with `READ ✓` or `WRITE ⚠`, so a model that reads
only the description knows whether a call mutates anything.

The page shows provider cards, aliases, the reference editor (`Set reference` /
`Reference`), Test connection, Logout, and the Gitea Base URL form. It renders
loading, busy, disabled, resolved, unresolved, expired and error states.
`Logout` asks for confirmation; a value that still resolves from an environment
layer is reported as such instead of pretending it is gone.

Private clone/pull use HTTPS only (HTTP is accepted solely for loopback test
fixtures), refuse local `url.*.insteadOf`, credential-helper, HTTP proxy,
TLS (`sslCAInfo`/`sslCAPath`/certificate) and redirect overrides, disable hooks
and submodule recursion, and keep the token in a 0600 askpass file bound to the
selected provider origin. Pull fetches an explicit
trusted URL into an operation-specific ref and merges with `--ff-only`; it never
resets local changes or follows a mismatched `remote.origin`. Push remains
dry-run first.

GitHub's device flow needs no callback. The two redirect flows land on a listener
the plugin starts itself on port **53682** (published in `docker-compose.yml`) and
on the Paseo app's legacy callback path. Use the callback URI shown in the setup
panel; if a redirect cannot reach the daemon, paste the full callback URL
(containing `code` and `state`) into **Finish**.

Two behaviours worth knowing:

- **Tools reach new agents.** They are attached when a session opens, so a
  running agent keeps the tool set it launched with — start a new agent.
- **The sidebar needs a page refresh.** Paseo loads client bundles when the app
  connects; reload the browser tab after installing or updating the plugin.

To change the plugin, edit `plugins/paseo-connector/` and rebuild — the image
copies it to `/opt/paseo-plugins/paseo-connector` and the bootstrap installs it
as a directory source. `npm run typecheck` and `npm test` run in the plugin
directory; the latter exercises the credential resolver and action parity with
Node's TypeScript type stripping.

## SSH plugin (first-party port)

`plugins/paseo-ssh/` is a Paseo port of `@linxin666/dsh-ssh` **0.4.22**
(`dev` @ `5d92795`). The daemon half keeps the ssh2 engine (persistent pool,
ProxyJump chains, ProxyCommand, key/password/agent auth, agent forwarding,
exec, PTY, SFTP, tunnels, cluster). The DSH HTTP routes, WebSocket terminal,
global tools and `dshSsh` service are replaced with Paseo RPCs,
subscriptions, `defineAgentTool` and Paseo's own terminal tab.

| DSH construct | Paseo construct |
| --- | --- |
| `/api/dsh-ssh/*` routes | `server.handle(<defineRpc>)` |
| WebSocket PTY terminal | Paseo terminal tab + daemon PTY bridge |
| `ctx.tools.register(...)` | `defineAgentTool` + `agent.open.before` |
| `ctx.systemPrompt.section(...)` | `agent.open.before` → `appendSystemPrompt` |
| `ctx.provide('dshSsh', ...)` | RPCs only; Paseo has no cross-plugin service registry |
| native DSH center panel | `addScreen` + `addSidebarHeaderItem` (React Native) |

**What the screen does.** Hosts (CRUD, search, grouping, test, import
`~/.ssh/config` and the DSH store), managed keys, terminal sessions, transfers,
tunnels and cluster runs. The **Terminal** tab opens the SSH shell in Paseo's
own terminal tab, in a workspace you choose. That is what gives ANSI rendering,
input, resize, scrollback and mobile keyboards on web, iOS and Android;
keyboard-interactive 2FA is answered in the terminal.

**Agent tools.** `ssh_list`, `ssh_exec`, `ssh_upload`, `ssh_download`,
`ssh_tunnel`, `ssh_cluster`, attached to every agent session. Hosts must be
configured in the screen first; the tools cannot create or edit hosts. The
system-prompt announcement is off by default and enabled in the plugin's
settings.

**Paths.** `ssh_upload` reads a daemon-local path and `ssh_download` writes a
daemon-local path. The Transfer tab also has daemon-local upload/download on
every platform. **Device file transfer is web-only**: the public Paseo plugin
SDK has no document picker, so iOS/Android cannot select a device file. Web
uploads are sent in 4 MiB binary RPC chunks (below Android's 16 MiB limit) and
downloads are buffered in memory before the browser save.

**Data.** Hosts and managed keys live in
`paseo-home/.paseo/plugin-paseo-ssh/hosts.json` (`0600`, atomic writes);
passwords and passphrases are plaintext there, the same trust model as DSH.
Staging is under `paseo-home/.paseo/plugin-paseo-ssh/staging/`.

**Build detail.** `ssh2` is a runtime dependency. The image runs
`npm ci --omit=dev --omit=optional` and `scripts/patch-ssh2.cjs`, which removes
ssh2's two optional native probes (Paseo's bundler has no `.node` loader) and
shims CommonJS `__dirname` for the ESM server bundle. Paseo skips npm lifecycle
scripts, so the patch is also declared as `build` in `paseo-plugin.json`.

Full parity inventory and remaining gaps: `plugins/paseo-ssh/PARITY.md`.
Tests: `npm run typecheck`, `npx vitest run`, and the optional live-daemon
`PASEO_SSH_E2E=1` test described in the plugin README.

## Known limits

- **No browser OAuth inside the container.** There is no browser and no
  keychain. Log in with the CLI's device-code / URL flow, or export an API-key
  environment variable in `docker-compose.yml` and recreate the container.
- **`gh` starts unauthenticated.** `gh auth login` needs a browser or a token:
  pass `GH_TOKEN` as an env var in `docker-compose.yml` for headless use.
- **Image size.** Node 22 plus Node 24, platform-tools and twenty global CLIs
  make this image large (~9 GB of content). That is the cost of a single
  container with every agent available.
- **Agents run as uid 1000.** `/home/paseo/workspace` must be writable by
  `1000:1000`; `run.sh` fixes it, and a wrong owner produces an explicit error
  from `entrypoint.sh` instead of a bare `mkdir: Permission denied`.
- **The workspace lives at `~/workspace`.** The bind mount targets
  `/home/paseo/workspace`, not `/workspace`, because Paseo defaults a new
  workspace to `~/workspace`. Mounting it at `/workspace` left that path missing
  and the UI failed with `Parent directory not found: /home/paseo/workspace`.
- **Any Host header is accepted** (`PASEO_HOSTNAMES=true`). Fine behind a
  private network; replace it with a comma-separated hostname list if you put a
  reverse proxy in front of the daemon.
- **Dictation is off** (`PASEO_DICTATION_ENABLED=false`) to avoid a ~1GB speech
  model download into the state volume on first boot.
- **Relay is off** (`PASEO_RELAY_ENABLED=false`): clients must reach port 6767
  directly, so no remote access outside your network without a tunnel.

## Desktop vs Docker: what you lose

The desktop app is a GUI *and* a daemon in one process on your own machine. This
container is only the daemon plus the web UI, so:

| Capability | Desktop | This container |
| --- | --- | --- |
| Daemon + agents | yes | yes |
| Full UI | native app | bundled web UI (same feature set) |
| Terminal / editor integration | native | web terminal (bash) only |
| Voice dictation | yes (mic) | off (`PASEO_DICTATION_ENABLED=false`) |
| OS keychain for agent logins | yes | no keychain; credentials are plain files in `./paseo-home` |
| Browser OAuth at login time | opens a browser | device-code / URL flow or API-key env vars |
| Git credentials / SSH agent | host keychain + agent | whatever you mount or set as env |
| Local model / GPU accel | host GPU | CPU only unless you pass `--gpus` |
| Auto-update | app updater | rebuild the image |
| Chromium sandbox for the app | yes on .deb/.rpm | n/a (no Chromium in the container) |
| Relay pairing from the app | yes | off; direct connection only |

### Things that behave differently

- **Plugins live in the volume**, not the image. They are installed on first
  start by `entrypoint.sh`; a `paseo plugin add` done while the daemon runs is
  persisted in `./paseo-home`, so it survives a rebuild.
- **CLI updates** go to `/home/paseo/.npm-global` (first on `PATH`) and shadow
  the baked-in copy, so you can update an agent without rebuilding.
- **`dsh` needs Node 24**, the daemon needs Node 22. `/usr/local/bin/dsh` is a
  wrapper around `/opt/node24`; do not put `/opt/node24/bin` on `PATH`.
- **Image size is real**: ~9 GB of content, more in the build cache. Everything
  is installed system-wide at build time; nothing is trimmed per platform.

## Verified in this build

- container runs as `uid=1000(paseo) gid=1000(paseo)`
- `/api/health` returns `{"status":"ok"}` and `/` serves the web UI (200)
- plugins `dsh-paseo` and `adb` report `running`; no Freebuff plugin is present
- `freebuff` CLI is on `PATH` and runs independently of any plugin
- `SHELL=/bin/bash` is in the daemon environment, so terminals open bash
- `gh` resolves to `/usr/bin/gh` and reports its version
- no `password` key in `config.json`: authentication is disabled
- `daemon.relay.enabled=false`, `daemon.listen=0.0.0.0:6767`
- CLIs resolve from both a plain shell and `bash -lc`
- the workspace survives a container restart (bind mount, writable as 1000)
