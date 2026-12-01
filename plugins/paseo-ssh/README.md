# SSH — Paseo plugin

A Paseo port of [`@linxin666/dsh-ssh`](https://github.com/zhu1090093659/dsh-web/tree/dev/packages/dsh-ssh)
**0.4.22** (`dev` @ `5d92795`). The daemon half keeps the original ssh2 engine
(pool, jump hosts, ProxyCommand, auth, agent forwarding, exec, PTY, SFTP,
tunnels, cluster). The DSH routes, WebSocket terminal, global tool registry,
system-prompt section and `dshSsh` service are replaced with Paseo RPCs,
subscriptions, `defineAgentTool` and Paseo's own terminal tab.

The full upstream inventory and the deliberate differences are in
[`PARITY.md`](./PARITY.md).

## What it adds

- **SSH** sidebar item and screen with six tabs: Hosts, Keys, Terminal,
  Transfer, Tunnels, Cluster.
- **Host inventory**: create/edit/delete/test, search, group by environment or
  tags, per-group test-all, import from `~/.ssh/config`, one-time import from a
  DSH `dsh-ssh.json` store.
- **Managed keys**: local path + optional passphrase + note; only metadata is
  stat'ed, private-key contents are never copied or read.
- **Auth**: key, password, ssh-agent, passphrase keys, ProxyJump chains,
  OpenSSH ProxyCommand, opt-in agent forwarding.
- **Terminal**: a daemon-side PTY bridged to **Paseo's terminal tab**. Paseo
  renders ANSI, handles input, resize and scrollback on web, iOS and Android;
  keyboard-interactive 2FA is answered in the terminal.
- **Transfer**: daemon-local paths on every platform; device files on web with
  chunked binary RPCs (4 MiB chunks, below Android's 16 MiB single-send limit).
- **Tunnels**: loopback-only local port forwarding, live list, stop/stop-all.
- **Cluster**: one command across hosts selected by aliases/environment/tags.
- **Six agent tools**: `ssh_list`, `ssh_exec`, `ssh_upload`, `ssh_download`,
  `ssh_tunnel`, `ssh_cluster`, attached through `agent.open.before`.
- **Settings screen**: announce-to-agent and connect timeout. Paseo's plugin
  enable/disable is the master switch.

## Install (development)

Paseo runs a directory plugin from the folder. Runtime dependencies must be
present in that folder:

```bash
cd paseo-docker/plugins/paseo-ssh
npm install                 # installs ssh2 and dev typecheck deps
node scripts/patch-ssh2.cjs # removes two optional native probes (see below)
npm run typecheck
paseo plugin add "$PWD"
paseo plugin ls paseo-ssh
```

`paseo plugin reload paseo-ssh` after editing. The daemon must have
`pluginsEnabled: true`.

### Why the patch script

Paseo bundles every static `require`. `ssh2` probes two optional native addons
inside `try/catch` (`cpu-features` and `sshcrypto.node`), and the bundler has no
loader for `.node`. `scripts/patch-ssh2.cjs` removes those probes so ssh2 uses
Node's pure-JS crypto. It also shims `__dirname` for the Emscripten poly1305
module and the Windows Pageant helper, because the server bundle runs as ESM.
The script is idempotent and is declared as `build` in `paseo-plugin.json` for
managed installs.

## Data and security

| Path | Contents |
| --- | --- |
| `$PASEO_HOME/plugin-paseo-ssh/hosts.json` | Hosts and managed keys, format version 1, `0600`; directory `0700`; atomic writes |
| `$PASEO_HOME/plugin-paseo-ssh/staging/` | In-flight upload/download staging, `0700`; files `0600` |
| `$PASEO_HOME/plugin-paseo-ssh/bridge.cjs` | Terminal bridge script written by the daemon |

- Passwords and passphrases are **plaintext** in the 0600 store, the same trust
  model as the DSH plugin. The client never receives a stored password or
  passphrase back.
- The client can edit public host fields and key paths. `proxyCommand` is
  returned to the host form for editing but is reduced to a boolean in the agent
  tools and is never part of an agent-facing row.
- Agent forwarding is off by default; when on, the remote can sign with this
  machine's agent.
- Tunnels listen on `127.0.0.1` only.
- Remote output is returned verbatim and may contain secrets.
- Host key verification is not implemented, matching upstream.
- No telemetry and no external publishing.

## Terminal bridge

`ssh.terminal.open` creates the SSH PTY session, a loopback TCP listener with a
random token stored in a `0600` file, and returns the launch for Paseo's
terminal:

```text
Paseo terminal tab
  └─ node bridge.cjs <port> <token-file> <cols> <rows>
       └─ 127.0.0.1 listener (this plugin)
            └─ ssh2 shell channel
```

The bridge frames input, resize and output. Closing the Paseo terminal ends the
SSH shell; a dropped shell closes the bridge. 2FA prompts are written into the
terminal and answers are read from terminal input (password prompts are not
echoed).

## Tests

```bash
npm run typecheck
npm test                       # store, engine, PTY, tunnel, SFTP, bridge, RPCs
PASEO_SSH_E2E=1 \
  PASEO_URL=ws://127.0.0.1:6767/ws \
  npx vitest run --config tests/vitest.config.ts tests/e2e.test.ts
```

The e2e test needs a live Paseo daemon with this plugin installed and at least
one workspace. It creates a temporary host, opens a Paseo terminal through the
bridge, writes/captures input, exercises binary transfer chunks, then deletes
the host.

## Known gaps

See [`PARITY.md`](./PARITY.md). The important ones:

- **Device files are web-only.** The public plugin SDK has no document picker;
  iOS/Android use daemon-local paths. Web download currently buffers the file in
  memory before saving.
- **No sibling service.** Paseo has no cross-plugin cordis service; consumers use
  the plugin RPCs instead of `dshSsh`.
- **Terminal session semantics** belong to Paseo's terminal tab, not to a custom
  xterm reattach loop.
- **Pageant** uses `PASEO_SSH_PAGEANT_PATH` (or `./pagent.exe`) instead of
  ssh2's bundled path, because the server bundle has no `__dirname`.
