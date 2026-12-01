# dsh-ssh → Paseo parity inventory

Recorded before implementation, from the upstream source checkout.

## Upstream identity

| Fact | Value |
| --- | --- |
| Package | `@linxin666/dsh-ssh` |
| Version | **0.4.22** |
| Repository | `https://github.com/zhu1090093659/dsh-web` |
| Branch / commit | `dev` @ `5d92795af3ffef7714680bd880df7459112c671b` (2026-12-01) |
| Package path | `packages/dsh-ssh` |
| License | Apache-2.0 |
| DSH engine floor | `>=0.2.3-alpha.3` |
| Node floor | `^24.22.3 \|\| >=26.13.1` |
| Runtime deps | `ssh2`, `ws`, `@xterm/xterm`, `@xterm/addon-fit` |
| Tests | store, engine (embedded ssh2 server + real sshd), routes, tools, service, panel, terminal sessions |

Upstream is a DSH plugin with two halves:

- **host half** (`src/index.ts`): `webServer` routes, terminal WebSocket upgrade,
  `tools` registrations, `systemPrompt` section, and the `dshSsh` cordis service.
- **browser half** (`src/client`): a native DSH center-column panel with six tabs.

## Upstream surface inventory

### Host / config

| Item | Behaviour |
| --- | --- |
| Store | `$DSH_HOME/dsh-ssh.json` (default `~/.dsh`), format version 1, atomic tmp+rename, file `0600`, directory `0700`; corrupt file renamed aside, never overwritten |
| Host fields | `alias`, `host`, `port`, `user`, `auth {kind,keyPath,passphrase,password,agentPath}`, `proxyJump[]`, `proxyCommand`, `description`, `environment`, `tags[]`, `location`, `forwardAgent`, `createdAt`, `updatedAt` |
| Auth kinds | `key` (path + optional passphrase), `password`, `agent` (socket path, `pageant`, or empty = auto-detect `SSH_AUTH_SOCK` / Windows OpenSSH named pipe) |
| Alias grammar | `^[a-zA-Z0-9][a-zA-Z0-9._-]*$` |
| Host CRUD | list (search by alias/description/host/tag), create, update (PATCH), delete; delete/connection-field change drops the pooled connection and tunnels |
| Test | `echo ok` over the pool, 10 s command ceiling, latency reported |
| Import | parse `~/.ssh/config` with `Include` expansion; Host/HostName/User/Port/IdentityFile/IdentityAgent/ForwardAgent/ProxyJump/ProxyCommand/Description/Environment/Tags/Location; `Match`, wildcard, existing and invalid blocks skipped with reasons; missing HostName falls back to the pattern |
| Managed keys | name + absolute/`~` path + optional passphrase + note; existence checked by `stat` only; `usedBy` aliases; edit/delete never rewrites hosts or key files; `managedKeyId` is transient and resolved host-side |

### Engine

| Item | Behaviour |
| --- | --- |
| Connection pool | one persistent `ssh2` connection per alias, 30 min idle sweep, keepalive 15 s, `readyTimeout` 30 s default, reconnect up to 3 attempts on a broken connection |
| Jump hosts | `ProxyJump` chain by alias or `[user@]host[:port]`; each hop `forwardOut` to the next; ad-hoc hops reuse target auth; first hop may carry ProxyCommand |
| ProxyCommand | OpenSSH tokens `%h %p %r %n %%`, user shell, process-group cleanup, stderr surfaced |
| Auth | key/password/agent, keyboard-interactive auto-answer for password prompts, optional agent forwarding (`ForwardAgent` / `ssh -A`) |
| Exec | stdout/stderr separated, 2 MiB UTF-8 truncation guard, default 60 s timeout, cancellation, mid-flight reconnect/replay caveat |
| PTY | standalone non-pooled connection, `xterm-256color`, initial cols/rows, input, resize, pause/resume |
| SFTP | upload single file or recursive local tree, download single file, remote `ls`, progress frames, one channel per operation, absolute remote paths only |
| Tunnels | local listener on `127.0.0.1` only, pinned pooled connection, per-tunnel socket tracking, link-death retirement, stop/stop-all |
| Cluster | one command concurrently across hosts filtered by aliases/environment/tags (tags = ALL), default 8 workers, at least one non-empty selector |
| Host key verification | not implemented upstream (ssh2 defaults) |

### Agent tools

| Tool | Contract |
| --- | --- |
| `ssh_list` | secret-free host table; ProxyCommand reduced to `proxyCommandConfigured`; forward column |
| `ssh_exec` | alias + command + optional timeout; remote only; daemon-local commands use local tools |
| `ssh_upload` | daemon-local file → remote absolute path |
| `ssh_download` | remote file → daemon-local path; no directory download |
| `ssh_tunnel` | `start` / `list` / `stop` / `stop-all` |
| `ssh_cluster` | command + at least one of aliases/environment/tags, optional timeout/maxWorkers |

All tools read the same store as the GUI. Agents cannot create or edit hosts.

### Prompt / service / settings

| Item | Behaviour |
| --- | --- |
| System prompt | optional announcement (default off) naming the six tools, host store, limits and local/remote path distinction |
| `dshSsh` service | `apiVersion: 1`, `hosts.list/find`, `exec`, `upload`, `download`; thin forwarder over the same engine; secret-free; published only while the master switch is on |
| Settings | `announceToAgent` (default false), `enabled` (default true), `terminalFontFamily` (xterm font), `connectTimeoutMs` (1000–600000, default 30000) |
| Telemetry | anonymous daily install heartbeat to dsh-market.com |

### Browser panel

Six tabs, all sharing one host store:

1. **Hosts** — search, add/edit/delete/test, group by environment/tags, collapsible groups, per-group test-all, import `~/.ssh/config` with skip reasons, connect action.
2. **Keys** — managed-key CRUD, file existence, referencing hosts, passphrase clear, confirmation.
3. **Terminal** — one xterm view over multiple host PTY tabs; tab strip, new tab on the toolbar host, per-tab close; host-side session ids, scrollback replay, detach/reattach, exit keeps the final screen, close failure keeps the tab; keyboard-interactive 2FA modal; live terminal font.
4. **Transfer** — host + remote path, upload (browser file picker, NDJSON progress), download (progress + browser save), remote directory browser.
5. **Tunnels** — live list polled every 5 s while visible, per-row stop, stop-all scoped to alias, new-tunnel form.
6. **Cluster** — command, aliases/environment/tags filters, run, per-host result table with stdout/stderr/exit/duration.

## Paseo mapping

| DSH construct | Paseo construct |
| --- | --- |
| `/api/dsh-ssh/*` HTTP routes | `server.handle(<defineRpc>)` contracts in `shared/` |
| WebSocket terminal upgrade | **Paseo built-in terminal** driven by a daemon-side PTY bridge; no WebSocket surface |
| `ctx.tools.register(...)` global tools | `defineAgentTool` + `agent.open.before` |
| `ctx.systemPrompt.section(...)` | `agent.open.before` → `appendSystemPrompt` (when announced) |
| `ctx.provide('dshSsh', ...)` | No cross-plugin service registry in Paseo; the same face is exposed as RPCs. Documented gap. |
| DSH native center panel + slots | `addScreen` + `addSidebarHeaderItem` (React Native, phone-safe) |
| DSH Config schema settings page | `defineSettings` + `addSettingsScreen` |
| DSH connection/loopback fence | Paseo RPC authentication + daemon-managed plugin trust |
| DSH `enabled` switch | Paseo plugin enable/disable; no duplicate switch |
| DSH telemetry | Dropped; this port publishes nothing externally |

## Deliberate parity decisions and gaps

1. **Terminal rendering** — `@xterm/xterm` is DOM-only and the Paseo client bundle
   may not import DOM or arbitrary libraries, so the DSH xterm view cannot be
   ported literally. The port keeps the SSH PTY on the daemon and exposes it
   through a loopback bridge to **Paseo's own terminal tab**. That tab already
   provides ANSI rendering, input, resize, scrollback, mobile keyboards and
   safe-area handling on web, iOS and Android. The SSH screen lists sessions,
   focuses their terminal, and closes them. `terminalFontFamily` therefore has
   no Paseo equivalent and is not exposed.
2. **Terminal session lifetime** — Paseo owns the terminal tab and its
   scrollback. Our registry owns the SSH shell; a bridge disconnect ends the
   session. The DSH detach/reattach-by-id and 256 KiB host replay are replaced by
   Paseo's terminal persistence. Keyboard-interactive 2FA is answered in-band in
   the terminal (prompt text + hidden input) instead of a separate modal.
3. **Client files vs daemon files** — the public plugin SDK has no device file
   picker. Client-to-daemon transfer is implemented with chunked `Uint8Array`
   RPCs (4 MiB chunks, below Android's 16 MiB single-send limit) and a web-only
   DOM picker in `client/web.ts` (gated on `Platform.OS === "web"`). On iOS and
   Android the Transfer tab uses **daemon-local paths** only; a device file
   cannot be selected through the public SDK. Download on native writes to a
   daemon-local path; on web it saves through the browser. This is the one
   functional gap forced by the public client SDK.
4. **Sibling service** — Paseo plugins are separate daemon subprocesses with no
   shared cordis service. The upstream consumer is `dsh-task-board-ssh`, which
   injects `dshSsh` for its remote-run provider; a Paseo task-board port would
   have to call the plugin RPCs instead and cannot inject a service. The RPCs
   keep the same secret-free projection: no password, passphrase, key path,
   agent path or ProxyCommand text.
5. **`enabled`** — Paseo's plugin enable/disable is the master switch. The port
   does not add a second one.
6. **Storage** — hosts move to
   `$PASEO_HOME/plugin-paseo-ssh/hosts.json` (default `~/.paseo`), same
   version-1 shape, `0600`/`0700` and atomic writes. A one-time import from
   `~/.dsh/dsh-ssh.json` is offered in the Hosts tab.
7. **Prompt announcement** — retained as a setting, delivered through
   `agent.open.before`, and only when the setting is on. The text names the six
   Paseo tools and distinguishes daemon-local paths from remote paths.
8. **Host key verification** — unchanged from upstream (not implemented). The
   port does not silently claim a stronger guarantee.
9. **ProxyCommand / agent forwarding / jump hosts / pooling / SFTP / tunnels /
   cluster** — ported to the daemon subprocess with the same semantics.
10. **No external publishing** — no npm publish, no registry submission, no
    telemetry.

## Test plan

- Unit: store validation, alias grammar, managed keys, ssh_config parsing,
  connect config (auth/agent/forward), jump spec parsing, proxy token expansion,
  output truncation, cluster selectors, tunnel port validation.
- Integration (local fixtures): embedded `ssh2` server for exec/pool/jump/
  ProxyCommand/PTY/tunnel/cluster; real `sshd` when available for SFTP.
- RPC: host CRUD, import, keys, exec, cluster, ls, tunnels, transfer staging,
  terminal bridge launch metadata.
- Client: typecheck; audit `client/` for DOM/HTML; verify compact layout and
  dark theme.
- Paseo runtime: install as a directory plugin, confirm `running`, open the
  screen and sidebar item, attach a tool to a new agent, exercise a terminal
  through Paseo's terminal tab (render/input/resize), and verify web client
  upload/download.

## Validation performed

Local fixtures (embedded `ssh2` server + real file-backed SFTP server):

- `npm test`: **33 passed** across store, engine, transports, cluster,
  PTY, tunnel, SFTP, terminal bridge, 2FA, RPC wiring and agent hook.
- Covered: host CRUD, search, managed keys, DSH store import, `ssh_config`
  import/skip reasons, ProxyCommand (`socat - TCP:%h:%p`), ProxyJump chain,
  agent-forwarding refusal without a local endpoint, exec/stdout/stderr/exit,
  pool reuse, cluster ALL-tags, PTY input + window-change, tunnel forwarding,
  SFTP upload/download/ls + recursive upload, terminal bridge hello/input/
  resize/output, in-band keyboard-interactive 2FA, binary chunk framing, and
  the six-tool hook.
- Live daemon (`PASEO_SSH_E2E=1`): **3 passed** against Paseo 0.18.2. The test
  creates a temporary host, calls `ssh.hosts.test`, opens a Paseo terminal
  through the bridge, writes and captures `e2e-terminal`, sends a 4 MiB binary
  upload chunk, commits it, downloads a chunk, then deletes the host. Daemon
  logs show `create_terminal_request`, `terminal_input`,
  `capture_terminal_request`, `kill_terminal_request`, `plugin.rpc.invoke` and a
  binary frame.
- Plugin status: `paseo plugin ls` reports `running`; the catalog contains a
  compiled client bundle; `settings.preferences.read` and
  `settings.terminal.read` both answer `ready`.
- Client bundle audit: no DOM/HTML/`className`/`onClick` outside
  `client/web.ts`; `client/web.ts` is gated on `Platform.OS === "web"`.
- Docker preparation simulated from a clean copy: `npm ci --omit=dev
  --omit=optional` + `scripts/patch-ssh2.cjs` loads ssh2 successfully.

Not validated in this environment:

- A real iOS/Android device or emulator. The design deliberately uses Paseo's
  terminal tab (the same renderer the app uses everywhere) and 4 MiB chunks
  below Android's 16 MiB single-send limit, but a device run remains desirable.
- A full `docker compose build` (no Docker daemon in this environment). The
  Dockerfile step was exercised as the equivalent clean `npm ci` above.
- Pageant on Windows (no Windows host); `PASEO_SSH_PAGEANT_PATH` is the
  documented override.
- Visual inspection of the screen on a narrow window/dark theme (no browser
  automation installed). The client bundle compiles and the contributions are
  registered.
