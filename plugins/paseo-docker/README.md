# Docker for Paseo

The Docker sidebar item and agent panel: containers, images, Compose projects,
networks and volumes on the Paseo daemon machine and on SSH targets. **Read-only
by default.**

This is a port of `@hyzyn/dsh-docker` 0.13.2. See `PARITY.md` for the surface
inventory and the deliberate differences.

For the `paseo-docker` image, copy this folder to `/opt/paseo-plugins/paseo-docker`,
run `npm ci --omit=dev --omit=optional --no-audit --no-fund` and
`node scripts/patch-ssh2.cjs` in it, then add
`/opt/paseo-plugins/paseo-docker` to `PASEO_PLUGINS`. Installation into the
running daemon is left to the operator.

## What you get

- A **Docker** sidebar entry that opens a DSH-sized floating window on wide layouts (up to 1180×820, centered, with its own header and backdrop) and the host's bottom sheet on compact ones, with the current view still underneath. No workspace chooser is involved. A **right Explorer workspace panel** (beside Changes) remains the docked route, and the standalone screen registration stays available for deep links.
- **Containers** with search, running/all filter, auto refresh, live resource
  usage, logs (follow, filter, level threshold, `.log` / `.md` export), details
  and one-shot exec.
- **Activity** driven by `docker events`, with a debounced list refresh.
- **Merged logs** for 2–3 selected containers and for Compose projects.
- **FOLLOW** live logs and a snapshot-polling fallback when Follow is off,
  with scroll-up pause, back-to-bottom, timed line reassembly, level colouring
  and export of the full selected window (the buffer keeps 5,000 lines).
- **Images** with details, build history, remove and dangling prune, plus a
  live pull-progress stream.
- **Networks**, **volumes** and **Disk** (`docker system df`, read-only, fetched only when the tab is opened) with details, remove and prune.
- **Overview** across every configured target: each target lands
  independently, so one unreachable SSH host blanks only its own card, plus a
  cross-target "needs attention" table (OOM, dead, unhealthy, restarting,
  non-zero exit).
- **18 agent tools**, the same names and split as upstream.

## Targets

| Kind | Meaning |
| --- | --- |
| `local` | The Docker CLI on the machine running the Paseo daemon |
| `ssh` | A remote host over `ssh2` |

An SSH target can reference a **connection-book entry** from the installed
Paseo SSH plugin (`$PASEO_HOME/plugin-paseo-ssh/hosts.json`, read-only), or use
inline `host` / `username` / `auth` / `keyPath` / `password` / `passphrase`.

Passwords and passphrases can be literal or `env:NAME` references. `env:NAME`
is resolved from `$PASEO_HOME/.credentials.yaml`, the daemon environment and
`$PASEO_HOME/.env`, in that order. Values never return to the client; the screen
only shows "password set".

Host keys use trust on first use: the first connection records the SHA-256
fingerprint set, and a later change rejects the connection. Delete the record
in Settings → Plugins → Docker after confirming a reinstall or rekey.

## Read-only by default

The Docker socket is close to root on the target host. Two independent switches
guard the plugin:

- **Allow mutations** — container start / stop / restart / remove, image remove
  / prune / pull, network and volume remove / prune.
- **Allow exec** — the one-shot `docker exec` channel and the `docker_exec`
  tool. The Terminal button runs an interactive shell in a Paseo terminal and is
  not governed by this switch.

While a switch is off, its agent tools are not attached at all and its RPCs
refuse. Both switches default to off and are changed only in this plugin's
settings screen.

A switch alone is not enough. The capability is effective only with an
out-of-band **host grant**:

- set `PASEO_DOCKER_ALLOW_MUTATIONS=1` or `PASEO_DOCKER_ALLOW_EXEC=1` in the
  daemon's launch environment, or
- open Settings → Plugins → Docker, turn the switch on, copy the command the
  card shows, run it once on the daemon host, and let the card confirm it.

The in-place grant is written to
`$PASEO_HOME/plugin-paseo-docker/grants.json` (mode 0600) and can be revoked in
the card. A launch-environment grant has no revocation button; remove the
variable and restart the daemon. In the DinD profile the grant is written to
`grants-dind.json` instead and applies to local targets; see
the repository root `docker-compose.dind.yml` and `DIND.md`.

The local switches and launch-environment grants apply to local targets.
Each saved SSH target has separate **Allow exec** and **Allow changes**
switches. Both start off, including for previously saved SSH targets. Turn
one on and run its confirmation command on the daemon host. Turn it off
to revoke that capability. Replacing the saved connection or deleting the
target clears its grants. Existing agents keep their tool list until they
reopen, and every call checks the current grant.

Destructive panel actions ask for a second confirmation. `docker rm` and
`docker image rm` run **without `-f`**; images prune only dangling images;
volume prune never passes `--all` (Docker before 23 removes unused named volumes
anyway, as the confirmation says).

Every mutation or exec that passes the switch writes one audit line to the
plugin log:

```text
[paseo-docker] capability-use: capability=allowMutations source=rpc action=container.remove target=local ref=web ok=true durationMs=123
```

Exec commands are recorded in `detail`, truncated to 200 characters with
control characters escaped.

## Settings

Settings → Plugins → Docker (dense three-column form with inline target rows and one Save button):

| Field | Default | Meaning |
| --- | --- | --- |
| Plugin enabled | on | Master switch beside Paseo's own plugin switch |
| Allow mutations | off | Mutating tools and RPCs; needs a host grant |
| Allow exec | off | One-shot exec tool and RPC; needs a host grant |
| Announce Docker tools to agents | on | System-prompt section |
| Docker CLI | `docker` | Name or absolute path; podman works where its output matches |
| Exec timeout | 30 s | 1–120 |
| Poll interval | 5 s | 1–60 |
| Default log tail | 200 lines | 1–5000 |
| Output limit | 512 KB | 1–8192, per command |
| Allow ProxyCommand | off | Lets a connection-book entry run its ProxyCommand |
| Targets | none | Local and SSH targets; edited inline and saved together, with staged deletes and key passphrases |
| SSH host keys | none | TOFU records, deletable |

Targets are edited inline in the dense settings form; deletes are staged until Save, unchanged rows are not rewritten, and existing target names stay fixed. SSH key auth has a passphrase field again. Targets and host keys are stored in
`$PASEO_HOME/plugin-paseo-docker/targets.json`, mode `0600`. The Paseo settings
document holds only switches and limits.

## Agent tools

Always available: `docker_targets`, `docker_connect_local`, `docker_ps`,
`docker_attention`, `docker_inspect`, `docker_logs`, `docker_logs_grep`,
`docker_stats`, `docker_events`, `docker_images`, `docker_image_inspect`,
`docker_networks`, `docker_volumes`.

With **Allow mutations**: `docker_action`, `docker_image_remove`,
`docker_image_prune`, `docker_image_pull`.

With **Allow exec**: `docker_exec`.

`docker_ps` and `docker_attention` accept `target:"*"` and return one group per
target; an unreachable target fails only its own group. Omitting `target` works
only when one target is configured.

Recommended order: `docker_targets` → `docker_connect_local` when nothing is
configured → `docker_attention` (use `*` when unsure which machine) →
`docker_ps` → `docker_logs` / `docker_logs_grep` → `docker_inspect` →
`docker_stats` / `docker_events`.

## DinD profile (dedicated local engine)

The repository root ships `docker-compose.dind.yml`, an opt-in override that
adds a private Docker-in-Docker engine and points this plugin's local `docker`
CLI at it over a Unix socket:

```bash
docker compose -f docker-compose.yml -f docker-compose.dind.yml up -d
```

The base engine has no published port, no TCP listener and no host Docker
socket. The app mounts the socket volume read-only and joins the engine's
named `paseo-dind` group. The optional Sysbox profile is an independent overlay
that uses scoped mTLS on a private network instead (no published port; 2376
requires a client certificate) and gives the app only a client-cert volume.
Both profiles bind the Paseo ports to loopback by default. The app keeps the
base stack's non-root user, drops all capabilities and sets
`no-new-privileges`. Its entrypoint provisions the plugin's real contract files
with `umask 077` on first start (`grants-dind.json` and the plugin settings).
DinD creates a missing local target automatically and pins local Docker calls
to `/usr/bin/docker` and the deployment endpoint. SSH targets use the remote
host's `docker` for diagnostics, including logs and stats. Each SSH target
requires its own grants for changes and exec. The default profile uses its
own local grant file.

For a privilege-free engine, install Sysbox CE and use the independent
overlay:

```bash
# .env: required; the app and engine share dind-tls
PASEO_DIND_SYSBOX_PASSWORD='change-me'
docker compose -f docker-compose.yml -f docker-compose.dind-sysbox.yml up -d
```

The password is required because nested workloads on `dind-tls` can reach the
app's internal `6767` even with loopback host ports. The engine then runs under
`sysbox-runc` with `privileged: false`; the app uses scoped mTLS and a
client-only cert volume. Sysbox is the hardened profile. The privileged base is
a trusted-workload fallback only: it can expose host devices and the kernel
attack surface. See `DIND.md` for the purge, trust boundary and residual
limitations.

## Limits

- No interactive TTY in `docker_exec`; use the Terminal button or a Paseo
  terminal for a shell.
- SSH interactive exec copies the `ssh … docker exec -it …` command because the
  browser holds no SSH credentials.
- Compose grouping reads `com.docker.compose.project` only; Swarm stack labels
  are not grouped.
- There is no `docker build`, `save`, `load`, `push` or Compose orchestration.
- Network and volume removal/pruning have panel RPCs but no agent tools.
- The DSH per-call tier gate has no plugin-level equivalent; Paseo's provider
  approval policy applies to tool calls.

## Development

```bash
npm install
npm run typecheck
npm test
```

`npm test` runs the English-only gate (raw and decoded `\u` / `\x` escapes), the
TypeScript check and the DinD profile tests (server-side scope, profile-specific
grants, the runtime provisioning helper and the tracked compose files). No
Chinese text ships anywhere in the plugin.

## License

Apache-2.0; the full upstream license text is in `LICENSE`. Portions derived
from `@hyzyn/dsh-docker`; see `NOTICE`.
