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

Print the versions actually baked into the image:

```bash
docker exec paseo bash -lc '
  for b in claude codex copilot opencode cline codebuddy glm-acp-agent grok \
           kilo mcode qwen freebuff agy agent devin qoder kiro-cli dsh gh adb; do
    printf "%-14s %s\n" "$b" "$(command -v $b || echo MISSING)"
  done'
```

`claude`, `codex`, `copilot`, `opencode`, `cline`, `freebuff`, `dsh`, `adb` and
`gh` are hard requirements: the image does not build without them. The rest are
best-effort and only warn.

### Logging in

Every CLI runs as the `paseo` user, so exec into the container as uid 1000:

```bash
docker exec -it -u 1000 paseo claude
docker exec -it -u 1000 paseo gh auth login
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
```

`paseo-cli-update` runs `npm install -g --prefix /home/paseo/.npm-global`, and
`/home/paseo/.npm-global/bin` is **first** on `PATH`, so the new binary shadows
the one baked into the image. Follow with `docker compose restart paseo` when
the daemon spawns that CLI.

`dsh` is the exception: it needs Node 24, so update it through that runtime:

```bash
docker exec -u 0 paseo npm_config_prefix=/opt/node24 \
  /opt/node24/bin/node /opt/node24/lib/node_modules/npm/bin/npm-cli.js \
  install -g @deepseek-ai/dsh@0.2.2-rc.5
```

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

Three plugins are bootstrapped:

| Plugin | Source | What it adds |
| --- | --- | --- |
| `dsh-paseo` | `liuxing7954/dsh-paseo` | DeepSeek Harness as a native Paseo provider |
| `adb` | `ajma/adb` | Android device management |
| `paseo-connector` | `/opt/paseo-plugins/paseo-connector` | GitHub/Gitea/Cloudflare tools + a **Connector** sidebar page (see below) |

The Freebuff **terminal plugin** is deliberately not installed — the `freebuff`
CLI itself is present and can be run from any terminal.

Anything else you install later through **Settings → Plugins** or
`paseo plugin add` is written to the same volume and persists across restarts
and rebuilds; `PASEO_PLUGINS` only controls the initial bootstrap set.

Plugins cannot be baked into the image: they live under
`$PASEO_HOME/plugins/<id>/<uuid>/node_modules/...` and are recorded in
`config.json`, both of which sit on the `/home/paseo` volume, so anything
written at build time is hidden by the mount.

On start, `entrypoint.sh`:

1. waits up to 180s for `http://127.0.0.1:6767/api/health`;
2. reads `paseo plugin ls --json` and, for each entry in `PASEO_PLUGINS`
   (`liuxing7954/dsh-paseo`, `ajma/adb`, `/opt/paseo-plugins/paseo-connector`),
   runs `paseo plugin add <source>` only if that plugin ID is absent;
3. skips `paseo plugin enable` when the plugin already reports `running`;
4. writes `paseo-home/.paseo/.plugins-bootstrapped` only if every plugin ended
   up installed. Otherwise it logs the failures and leaves the marker absent,
   so the next start retries.

Plugins are installed **after** the daemon is healthy, never with
`paseo plugin update --all`. To force a re-run:

```bash
rm paseo-home/.paseo/.plugins-bootstrapped
docker compose restart paseo
docker compose logs -f paseo        # watch the [paseo-entrypoint] lines
docker exec -u 1000 paseo paseo plugin ls --json
```

## Connector plugin (first-party port)

`plugins/paseo-connector/` is a Paseo plugin, not a DSH bundle. It is the port
of the DSH `connector` bundle, and it is what makes the tools usable by **any**
agent in Paseo, not only DSH agents.

| DSH construct | Paseo construct |
| --- | --- |
| `ctx.tool(...)` global registry | `defineAgentTool` + `agent.open.before` hook |
| `/api/connector` host routes | `server.handle(<defineRpc>)` |
| `$DSH_HOME/.credentials.yaml` refs | `server.registerSettings(connectorSettings)` |
| sidebar page in the client bundle | `client.addSidebarHeaderItem` + `client.addScreen` |

**Agent tools** (attached to every session Paseo opens, whatever the provider):

| Tool | Verbs |
| --- | --- |
| `connector_status` | read: which providers are connected, and the credential *source* — never a token |
| `connector_repos_list` | read: repositories, most recently pushed first |
| `connector_repo_actions` | read: `prs`, `issues`, `branches`, `commits`, `pr_files`, `pr_diff`, `blame`; write: `comment`, `issue_create`, `issue_state`, `pr_create`, `pr_merge`, `set_labels` |
| `connector_file` | read: `read_tree`, `read_file`; write: `put_file` |
| `connector_cloudflare` | read: `zones`, `dns_records`; write: `dns_record_create`, `dns_record_delete` |

Every description still opens with `READ ✓` or `WRITE ⚠`, so a model that reads
only the description knows whether a call mutates anything.

**Logging in is OAuth for every provider — there is no token field.** This
matches the DSH bundle, which also never asked for a token.

| Provider | Flow | What you need |
| --- | --- | --- |
| GitHub | Device flow | A public OAuth App **client id** (no secret). Paseo shows a code; approve it on `github.com/login/device` |
| Cloudflare | Authorization code + PKCE | A public OAuth client id (no secret) |
| Gitea | Authorization code | Instance URL, client id, client secret, and `<origin>/oauth/callback/gitea` registered as the redirect URI |

GitHub's device flow needs no callback, so it works behind any network. The two
redirect flows land on a listener the plugin starts itself on port **53682**
(published in `docker-compose.yml`); set **Callback origin** on the page when the
daemon sits behind a proxy, and register `<callback origin>/oauth/callback/cloudflare`
or `…/gitea` on the provider's OAuth app. If a redirect cannot reach the daemon,
paste the `code` from the callback URL into "Finish".

Tokens are written by the login into `paseo-home/.paseo/plugin-connector/credentials.json`
(mode 0600) — never into the settings document, never to the client, and never
to a model. The page only ever shows the connection state and the signed-in
account.

Each provider is rendered as a card, mirroring the DSH bundle:

```text
GitHub                                              [resolved]
default   GITHUB_TOKEN   [resolved]   auto-renew on   file
Signed in as octocat
[Logout]  [Test connection]  [Login]
```

- The **badge** is the login indicator: `resolved` (connected), `pending`
  (login in flight), `not connected`.
- **Test connection** makes one real call with the stored token and reports the
  answer, so a "connected" badge can be proven rather than assumed.
- **Logout** deletes the stored credential from the daemon.
- The client id / instance URL fields appear only while a provider is not
  connected, and `auto-renew` reflects whether the login returned a refresh
  token.

Two behaviours worth knowing:

- **Tools reach new agents.** They are attached when a session opens, so a
  running agent keeps the tool set it launched with — start a new agent.
- **The sidebar needs a page refresh.** Paseo loads client bundles when the app
  connects; reload the browser tab after installing or updating the plugin.

To change the plugin, edit `plugins/paseo-connector/` and rebuild — the image
copies it to `/opt/paseo-plugins/paseo-connector` and the bootstrap installs it
as a directory source.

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
