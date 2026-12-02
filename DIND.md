# Dedicated Docker engine (DinD profile)

`docker-compose.dind.yml` is an opt-in override for `docker-compose.yml`. It
adds a private Docker-in-Docker engine and points the Docker plugin's local
`docker` CLI at it. The host Docker socket is never mounted.

The overlays use the Compose `!override` tag to replace the base Paseo port
bindings with loopback-only ones, so Docker Compose 2.24.4 or newer is
required. On an older Compose, remove that block and set `PASEO_PASSWORD`
before exposing any non-loopback bind.

```bash
# start
docker compose -f docker-compose.yml -f docker-compose.dind.yml up -d

# stop (the engine data and socket volumes are kept)
docker compose -f docker-compose.yml -f docker-compose.dind.yml down

# purge the engine only
docker compose -f docker-compose.yml -f docker-compose.dind.yml rm -sf dind
docker volume rm paseo-docker_dind-data
```

For a privilege-free engine, install Sysbox CE on the host and use the
independent Sysbox overlay instead of the base DinD overlay:

```bash
# .env: required for the Sysbox profile; never commit this value
PASEO_DIND_SYSBOX_PASSWORD='change-me'

docker compose -f docker-compose.yml -f docker-compose.dind-sysbox.yml up -d
```

The password is required because the app and engine share `dind-tls`: nested
workloads can reach the app's internal, otherwise-unauthenticated `6767` even
though the host ports bind to loopback. The overlay fails to start if
`PASEO_DIND_SYSBOX_PASSWORD` is unset.

It sets `runtime: sysbox-runc` and `privileged: false`, and switches the app to
scoped mTLS over a private `dind-tls` network. The shared Unix socket cannot
cross Sysbox's user namespace, so this variant uses the standard Docker TLS
transport. The dind entrypoint generates CA/server/client certificates; a
one-shot `dind-certs-init` sidecar copies ONLY the client CA, certificate and
key into a separate `dind-client-certs` volume. The app mounts that volume
read-only at `/certs/client`; it never receives the server key or the whole
`/certs` tree. No port is published, and 2376 requires a client certificate.
The Sysbox overlay is independent of `docker-compose.dind.yml`, so it does not
inherit the base profile's socket mount or command.

## How the app reaches the engine

The two containers share one named volume, `dind-sock`, mounted at
`/run/paseo-dind` in the engine and READ-ONLY in the app. `dockerd` creates
`/run/paseo-dind/docker.sock` there, and the app gets:

```text
PASEO_DOCKER_DIND_HOST=unix:///run/paseo-dind/docker.sock
DOCKER_HOST=unix:///run/paseo-dind/docker.sock
```

A Unix socket only needs inode permissions, not a writable mount. There is no
TCP listener, no published port and no TLS certificate to distribute.

The app image creates a named `paseo-dind` group with GID `2375`. The sidecar
startup wrapper looks for a group at GID `2375` in the engine image; it reuses
that group's name when present, otherwise it creates `paseo-dind` (or
`paseo-dind-sock` if the name is taken) at GID `2375`, then passes the resolved
name to dockerd through `--group`. No assumption is made about the image's
`docker` group GID (it is 104 in some references), and no numeric `--group` is
used. The app joins GID `2375` through the named `paseo-dind` group.

The optional Sysbox overlay uses scoped mTLS instead (see below) because a
shared Unix socket cannot cross a user namespace without a mapped GID.

## Preauthorization

The app's entrypoint runs `/usr/local/bin/paseo-dind-provision` before the
daemon starts. It uses the plugin's real contract and `umask 077`:

| File | Mode | Purpose |
| --- | --- | --- |
| `$PASEO_HOME/plugin-paseo-docker/grants-dind.json` | `0600` | both Docker capabilities for this profile |
| `$PASEO_HOME/plugin-settings/paseo-docker/preferences.json` | `0600` | the two switches on, other defaults unchanged |

Both files are created when missing. An existing preferences file gets the two
switches enabled once, preserving every other value; a marker then keeps a
later switch-off from being undone. Revoking the grant in Settings → Plugins →
Docker, or editing a switch, survives a restart. The helper is a no-op unless
`PASEO_DOCKER_DIND=1`, and it never writes a nonce or confirmation file. The
settings file is validated against the plugin's real schema by `npm test`.

The grant file is profile-specific. A daemon started without
`PASEO_DOCKER_DIND` reads `grants.json`, so the DinD preauthorization cannot
follow the same Paseo home into the default profile and authorize SSH targets.

## Server-side scope

Use **Settings → Plugins → Docker → Targets → Add target → SSH host** to
configure a remote engine. Existing SSH targets are visible when using the
same home volume. The Docker plugin allows connection tests, container and
resource lists, inspect, logs, stats, and events over SSH. Remote commands
use `docker` on the SSH host.

SSH targets start with diagnostic access. After saving a target, use its
**Allow exec** or **Allow changes** switch to request that capability. Run
the confirmation command on the Paseo daemon host. Exec and changes have
separate grants tied to the saved SSH target, so you can enable exec for
troubleshooting while leaving lifecycle changes disabled. The server checks
the selected target for panel actions, agent tools, and image pull streams.
Exec runs inside the container and can modify it or access mounted resources.

The automatic DinD grants cover the dedicated local engine. Use the Paseo SSH
plugin for an interactive shell on the remote host.

Startup creates a local target if none exists and reserves all saved target
names. If exactly one local target exists, a tool call without a target
selects it. Set `PASEO_DOCKER_LOCAL_ONLY=1` in the daemon environment if
you want to hide and refuse all SSH targets.

The plugin also pins every local Docker invocation to `/usr/bin/docker`, an
explicit `--host` from `PASEO_DOCKER_DIND_HOST`, an empty `--config` directory,
and a scrubbed environment without `DOCKER_CONTEXT`. The `dockerBin` setting
and a user Docker context/config cannot redirect the DinD profile. The same
pin is applied to one-shot and streaming calls.

## Security boundary and residual limitations

The isolation is real but bounded. Read these before exposing the stack.

1. **Use Sysbox for untrusted workloads; the base engine is privileged.** A
   nested `dockerd` needs mount, iptables and cgroup access inside its own
   namespaces. `privileged: true` is not the host Docker daemon, but it can
   expose host devices and the kernel attack surface to containers inside the
   engine; a kernel or runtime escape is a host compromise. The base profile
   is a trusted-workload fallback only. The independent Sysbox overlay is the
   hardened profile.
2. **The DinD harness ports bind to loopback by default.** Nested workloads
   must not reach the passwordless Paseo UI through the host's LAN address.
   Both DinD overlays publish `127.0.0.1:6767` and `127.0.0.1:53682`. If remote
   access is required, set `PASEO_PASSWORD` and change the bind deliberately;
   do not expose the unauthenticated daemon to a network with untrusted
   containers.
3. **The app's socket access is root-equivalent for this engine.** That is the
   intended grant: it can manage every container, image, network and volume
   inside the dedicated engine. It cannot reach the host engine because the
   host socket is never mounted.
4. **The app rootfs is writable on purpose.** `/opt/paseo-plugins` and the
   GUI-updated CLI paths under `/home/paseo` must stay writable. The app is
   still non-root (`1000:1000`), runs with `cap_drop: ALL` and
   `no-new-privileges: true`. Do not add the host socket to make a read-only
   rootfs "work".
5. **The grant is a file under the home volume.** Anyone who can write that
   volume can grant capabilities. That is the same trust level as writing the
   daemon's settings, and it is why the file is `0600` and the directory is
   `0700`.
6. **A custom engine image must keep the official entrypoint and shell tools.**
   The sidecar wrapper creates or resolves GID `2375` itself, so it does not
   depend on the image's `docker` group GID. A custom `DIND_IMAGE` must still
   provide `/bin/sh`, `awk`, `addgroup` and
   `/usr/local/bin/dockerd-entrypoint.sh`; otherwise the wrapper cannot create
   the socket group or hand off to the official dockerd setup.
7. **The engine data is not backed up.** `dind-data` is scratch and can be
   purged. Push finished images to a registry or export them before removing
   the volume.
8. **The published image is linux/amd64 only.** The GitHub workflow builds and
   smoke-tests one platform. Do not assume the image runs on arm64.
9. **The CI runtime gate is the socket profile only.** The GitHub runner has no
   Sysbox, so the mTLS overlay is validated offline by the compose tests. The
   socket profile is started with temp home/workspace directories, exercised
   with a nested `hello-world`, checked for the provisioned 0600 contract and
   plugin bootstrap, then torn down with an always-run cleanup. The published
   image is the same local image the gate tested.

## Verification

```bash
# plugin contract and compose regression tests (no Docker daemon needed)
cd plugins/paseo-docker && npm test

# compose syntax (Docker CLI with the compose plugin)
docker compose -f docker-compose.yml -f docker-compose.dind.yml config

# after start: verify the default CLI reaches the dedicated local engine
docker exec paseo docker info
docker exec paseo printenv DOCKER_HOST
```
