# dsh-docker 0.13.2 → Paseo parity inventory

Recorded from the upstream checkout `gitea/dsh-docker` (commit `c86cb67`,
"Sync 0.13.2 from installed profile 2026-10-18") before implementation.

## Upstream identity

| Fact | Value |
| --- | --- |
| Package | `@hyzyn/dsh-docker` |
| Version | **0.13.2** |
| Repository | `https://github.com/hyzyn/dsh-plugin-kit`, package `packages/docker` |
| License | Apache-2.0 |
| DSH engine floor | `>=0.1.7-rc.2` |
| Node floor | `>=22.19.0` |
| Runtime deps | `@deepseek-ai/schemastery`, `@hyzyn/dsh-kit`, `ssh2` |
| Source size | host `lib/index.js` 4,058 lines, `lib/docker.js` 1,661, `lib/ssh-exec.js` 1,768, `lib/audit.js` 139; client `client-src/index.js` 9,302, `docker.css` 2,522; three smoke suites 4,955 lines |
| Tests | ps/stats/images/inspect parsing, argv construction, routes, SSE streams, tier gate, log window, browser performance |

Upstream is a DSH Web GUI plugin with two halves:

- **host half** (`lib/index.js`): `/api/dsh-docker/*` HTTP routes, four SSE
  long streams, 18 agent tools, a system-prompt section, the `docker` settings
  namespace, capability elevation and the tier gate.
- **browser half** (`client-src/`): a right-sidebar tab (with dock and modal
  fallbacks), container / image / compose / network / volume views, logs,
  stats, pull progress, exec drawer and the settings card.

## Upstream surface inventory

### Configuration

Settings namespace `docker`, hot-applied:

| Key | Default | Behaviour |
| --- | --- | --- |
| `enabled` | true | Master switch: tools unregistered, announcement withdrawn, data routes 403 |
| `announceToAgent` | true | Injects a system-prompt section naming the tools and the read-only default |
| `dockerBin` | `docker` | CLI name or path; validated, Windows paths allowed |
| `allowMutations` | false | Container and image mutations, network/volume removal and pruning |
| `allowExec` | false | The one-shot exec channel only |
| `execTimeoutSec` | 30 | 1–120 |
| `pollIntervalSec` | 5 | 1–60 |
| `logTailDefault` | 200 | 1–5000 |
| `maxOutputKb` | 512 | 1–8192 |
| `targets[]` | `[]` | `name`, `kind` (local/ssh), `book`, `host`, `port`, `username`, `auth` (agent/key/password), `keyPath`, `password`, `passphrase`, `agentForward` |
| `hostKeys[]` | `[]` | TOFU `host`, `port`, fingerprint set (legacy single `fingerprint` merged on load) |

`password` and `passphrase` accept `env:NAME` credential references, resolved
per operation through the DSH credential layer and then `process.env`. The
config snapshot returns only `passwordSet` / `passphraseSet`.

### Capability model

- Two independent switches, off by default.
- Their tools are **not registered** while off; the matching routes return 403.
- Two out-of-band grant channels: launch environment variables
  (`DSH_DOCKER_ALLOW_MUTATIONS`, `DSH_DOCKER_ALLOW_EXEC`) and an in-place grant
  (a challenge file under `<DSH home>/dsh-kit/`, a countdown panel, revoke).
- A separate per-call tier gate classifies tools as `read` / `write` / `exec`
  and asks the host approval layer under confined tiers.
- Every use that passes the gate writes one
  `[dsh-docker] capability-use: …` audit line to stdout; refusals are not logged.

### Targets and SSH

- `local`: `spawn(dockerBin, argv)` with no shell.
- `ssh`: pooled `ssh2` exec channel, one TCP connection per `user@host:port`
  (plus jump/proxy identity), 120 s idle sweep, 30 s sweep interval, keepalive
  10 s, 20 s connect timeout, TOFU host-key pinning, TOFU fingerprint set.
- Optional connection-book entry reuse (read-only) from the sibling dsh-tty
  plugin: host, port, user, auth, key path, password, passphrase, agent
  forwarding, ProxyJump (single hop), ProxyCommand behind tty's gate.
- Short-command gate (2 per connection), 8 long streams per target, reconnect
  once on a transport error or an exhausted channel budget.
- Remote argv is single-quote escaped (`shJoin`); local execution never uses a
  shell.

### Docker API

`DockerApi` methods: `probe`, `listContainers`, `inspect`, `attention`, `stats`,
`statsStream`, `events`, `eventsStream`, `images`, `imageInspect`, `imageRemove`,
`imagePrune`, `networks`, `networkInspect`, `networkRemove`, `networkPrune`,
`volumes`, `volumeInspect`, `volumeRemove`, `volumePrune`, `pull`, `pullStream`,
`logs`, `logsStream`, `logsGrep`, `action`, `exec`.

Key semantics preserved: argv-only construction, `assertRef` / `assertImageRef`
/ `assertName` / `assertBin` / `assertSince` allowlists, tolerant
`{{json .}}` parsing with degradation, output caps with `truncated`,
`docker rm` / `docker image rm` without `-f`, image prune without `--all`,
volume prune without `--all`, one `docker inspect` for authoritative OOM and
exit code, attention ordering (OOM > dead > unhealthy > restarting >
non-zero exit, newest first).

### Agent tools (18)

Always registered (13): `docker_targets`, `docker_connect_local`, `docker_ps`,
`docker_attention`, `docker_inspect`, `docker_logs`, `docker_logs_grep`,
`docker_stats`, `docker_events`, `docker_images`, `docker_image_inspect`,
`docker_networks`, `docker_volumes`.

With `allowMutations` (4): `docker_action`, `docker_image_remove`,
`docker_image_prune`, `docker_image_pull`.

With `allowExec` (1): `docker_exec`.

`docker_ps` and `docker_attention` support `target:"*"`; all other tools take
one target. Omitting `target` is allowed only when one target exists.

### Browser UI

- Carriers: session right-sidebar tab (default), dock right of the terminal,
  full-screen modal fallback; panel state kept across sessions; collapsing
  drops live streams.
- Toolbar: target picker, multi-target Overview (≥2 targets), segments
  Containers / Images / Compose / Networks / Volumes, search, state filter,
  auto refresh, Select for merging.
- Containers: cards with state/health/image/ports/compose/ID; view actions
  (terminal, logs, stats) and mutate actions (start/stop, restart, remove);
  whole mutate group locked while a command runs; remove confirmation.
- Details: overview (inspect + one-shot exec), logs (tail, timestamps, FOLLOW,
  auto refresh, text filter, level threshold, `.log`/`.md` export, line count),
  stats (`docker stats` snapshot + live 60-point CPU/memory sparklines).
- Logs: 5,000-line / 4 MB ring buffer, 2,000-row display cap, 150 ms chunk
  coalescing, windowed rendering, scroll-up pause and back-to-bottom, stable
  row ids, level inheritance for continuation lines, merged logs for 2–3
  containers (browser stream budget) and Compose projects, pause with a real
  buffer, by-arrival / by-time ordering.
- Activity strip: `docker events` stream, 9-action allowlist, 50-entry ring,
  8 visible, 500 ms debounced list refresh, manual reconnect after a terminal
  close, `ready` frame before "receiving live".
- Images: list/search, detail (size, layers, build history), remove, dangling
  prune, pull progress stream with per-layer upsert.
- Networks/volumes: list, detail, remove and prune with confirmations.
- Terminal: `docker exec -it '<container>' sh` hosted by dsh-tty when present,
  otherwise the command is copied.
- Right-click a log selection: send to the current session or fill the input.

## Paseo mapping

| DSH construct | Paseo construct |
| --- | --- |
| `/api/dsh-docker/*` routes | `server.handle(<defineRpc>)` contracts in `shared/contracts.ts` |
| Four SSE streams | `defineSubscription` + `useSubscription` |
| `ctx.tools.register` | `defineAgentTool` + `agent.open.before` |
| `ctx.systemPrompt.section` | `agent.open.before` → `appendSystemPrompt` |
| `docker` settings namespace | `defineSettings` host document + the Docker settings screen |
| `targets[]` / `hostKeys[]` in settings | `$PASEO_HOME/plugin-paseo-docker/targets.json` (0600) |
| Credential layer + `env:NAME` | the same `env:NAME` shape resolved from `$PASEO_HOME/.credentials.yaml`, the daemon environment and `$PASEO_HOME/.env` |
| tty connection book | read-only reuse of `$PASEO_HOME/plugin-paseo-ssh/hosts.json` |
| Right-sidebar tab / dock / modal | The global sidebar entry opens the host's controlled `Modal` (centered dialog on wide layouts, bottom sheet on compact ones) from the mounted sidebar item, so the current view stays underneath and no workspace chooser appears. `addWorkspacePanel` with `locations:["explorer"]` remains the docked right-Explorer route; `addScreen` remains for deep links. No arbitrary first-workspace choice and no module-global host state. |
| Terminal drawer via tty | Paseo's own terminal tab created with `docker exec -it` (local targets) |
| Settings card | `addSettingsScreen`, rebuilt as a dense three-column form with inline editable target rows, staged deletes, restored key passphrases and one Save. Only edited/new rows are written; existing names stay fixed. |
| Loopback HTTP fence + same-origin proof | Paseo authenticated RPCs; no HTTP surface |
| `enabled` | Paseo plugin enable/disable; no duplicate switch |

## Deliberate parity decisions and gaps

1. **Capability switches and grants** are preserved in effect: both default
   off; mutation/exec tools are absent while off; their RPCs refuse. A switch
   alone is not enough. The port keeps both out-of-band channels:
   `PASEO_DOCKER_ALLOW_MUTATIONS` / `PASEO_DOCKER_ALLOW_EXEC` in the daemon
   launch environment, and an in-place confirmation command whose nonce writes
   a 0600 grant record. The settings card shows the command, copies it, polls
   for confirmation and offers revoke. This closes the self-grant gap: a client
   that can write settings still cannot grant itself Docker access.
2. **Per-call tier gate** has no plugin-level equivalent. Paseo governs tool
   calls through the agent's provider approval policy and mode. The plugin still
   states destructive consequences in every tool description, asks for a second
   confirmation in the UI, and stamps that confirmation with the target it was
   opened under. This is the one security-layer change, documented rather than
   silently dropped.
3. **Settings and view state**: Paseo settings documents are readable by every
   authorized client, so targets and host keys live in a daemon-side 0600 JSON
   file, like the SSH port. The screen and RPCs expose only `passwordSet` /
   `passphraseSet`. The panel's target and segment use `useTabState` on the
   workspace tab. Paseo has no "follow across sessions" carrier, so the
   upstream **On session switch → Do not follow (default)** option has no
   equivalent: the Docker panel belongs to one workspace tab and is restored
   with that tab. Capability switches remain intent; the host grant is the
   boundary.
4. **`enabled`** is kept as an explicit setting beside Paseo's plugin switch.
   Off: no tools, no announcement, data RPCs refuse and live streams are
   aborted on save; the settings screen and target/grant management stay
   reachable, as `/config` did upstream.
5. **Connection book** is read-only reuse of the installed `paseo-ssh` store.
   There is no cross-plugin service registry, so this is data-level reuse, not
   code coupling. ProxyCommand uses this plugin's own `allowProxyCommand`
   setting because a sibling plugin's settings are not injectable.
6. **Terminal**: the dsh-tty drawer/tab integration cannot be ported; Paseo
   owns terminals. The Terminal button creates a Paseo terminal running
   `docker exec -it` for local targets. SSH interactive exec copies the command
   (the browser never holds SSH credentials; the same degradation DSH used).
7. **Log selection delivery** uses a long press (mobile-safe) instead of a DOM
   context menu. In an agent panel it sends to that agent; in the full screen it
   copies a prompt with 20 context lines.
8. **Log transport** is not SSE, but the semantics are kept: chunks are
   reassembled into complete lines on the daemon (logs, events, pull), the
   client keeps a 5,000-line ring, the full filtered window is rendered and
   exported (no silent 2,000-line slice), `ready` gates "live", Follow-off
   polls snapshots, and reconnect uses exponential backoff. The merge cap stays
   3 because the live event stream occupies the fourth stream slot.
9. **Audit** still writes one structured
   `[paseo-docker] capability-use: …` line per gated use to the plugin log
   (stdout), with commands truncated to 200 characters and control characters
   escaped. 403/refusal paths are not logged.
10. **No image builds, `docker push`, Compose orchestration or network/volume
    agent tools** — unchanged from upstream.
11. **Floating-window geometry**: the wide global window uses the public
    `react-native` `Modal` as an outer carrier, because the installed host
    `AdaptiveModalSheet` caps its desktop card at `maxWidth: 520`. The carrier
    is transparent with no animation, a `min(1180px, viewport - margins)` by
    `min(820px, viewport - margins)` card and DSH-like 3vh margins (clamped
    12–32px), backdrop, and its own title / status / refresh / close header.
    Compact layouts keep the host bottom sheet (65% / 90% snap points), where
    safe areas and gestures are already correct, and docked panels keep the
    host surface. Inside the carrier the surface measures its own width, uses
    DSH's auto-fill `minmax(280px, 1fr)` rule with 12px gaps and 12px insets,
    and switches the toolbar to a stacked compact form below 720px.
    `DockerDialog` keeps target selection, confirmations and log selection in
    an in-frame overlay while floating and delegates to the host SDK `Modal`
    when docked or compact. The overlay stack closes topmost first on Escape
    and Android back. Host modals remain outside the RN carrier on purpose:
    react-native-web portals the carrier to `body` at `z-index: 9999`, while
    host SDK modals portal into `#overlay-root` at `z-index: 1` (layers
    10/20/1e4), so nesting host modals inside the RN carrier would hide them.
12. **Global-window terminals**: the sidebar window is not bound to a
    workspace, so the Terminal action copies `docker exec -it …` instead of
    creating a Paseo terminal tab. The docked Explorer panel, agent panel and
    screen still pass their workspace and create the tab as before.

## English-only pass

- The client ships **one** `en` resource through `defineTranslations`; there is
  no `zh-CN` resource, no `I18N_ZH` dictionary and no locale branch.
- Host strings (guidance, 18 tool descriptions, every parameter, errors, probe
  tiers, SSH/TOFU messages, audit) are English.
- Engine comments and `.d.ts`-style notes were removed/translated; CSS from the
  DSH client is not shipped.
- `scripts/check-english.mjs` is the ship gate: it scans source and decodes
  `\uXXXX` / `\xHH` before scanning, so escaped payloads are caught too.
- `npm test` runs the gate and `tsc --noEmit`.

## Test plan

- Unit: `assertRef` / `assertImageRef` / `assertName` / `assertBin` /
  `assertSince`, ps/stats/inspect/images/network/volume parsing, attention
  ordering, log grep windows, target resolution, book mapping, secret merge,
  host-key merge.
- Integration: fake `docker` CLI for local flows; embedded ssh2 server for the
  SSH pool and TOFU; subscription framing for logs/stats/events/pull.
- RPC: all contracts, capability refusals, multi-target aggregation, target CRUD,
  connect-local idempotence, host-key deletion.
- Client: typecheck, English gate, bundle compile, compact layout and dark theme.
- Paseo runtime (performed by the user at final installation): install as a
  directory plugin, confirm `running`, open the screen and the agent panel,
  exercise connect-local, a local container flow, settings save, and an agent
  tool listing.

## Validation performed

- `tsc --noEmit`: clean, with no `@ts-nocheck` in the Docker/SSH engine modules.
- `node scripts/check-english.mjs`: clean (31 source files, raw and decoded).
- A clean `npm ci` from the shipped lockfile followed by `npm test` passes
  (English gate plus `tsc --noEmit`).
- esbuild bundle of `index.server.ts` and `index.client.tsx`: both build.
- Server module loads under Node 22; `contribute()` registers 32 RPC/subscription
  handlers (including grants) and the `agent.open.before` hook; the default
  hook attaches exactly 13 read-only tools and the English announcement. With
  both switches and both host grants on it attaches all 18; a switch without a
  grant keeps the tools off and the RPC refuses.
- Grant flow exercised end to end on a temporary PASEO_HOME: begin → run the
  printed command → poll → granted → revoke. Env-grant and disabled-plugin
  paths also verified.
- Partial-chunk fixtures verified line reassembly for logs and events (`par` +
  `tial line` becomes one `partial line` event); the corrupt target store is
  moved aside instead of overwritten.
- Real-browser visual checks (isolated fixture harness, no live Docker RPC): `/tmp/paseo-docker-panel-final.png` at exactly 828x708 with two targets, a single target dropdown label and the full Aggregate label, `/tmp/paseo-docker-settings-final.png` at exactly 1050x891 with two inline target rows, plus `/tmp/paseo-docker-disk.png`, `/tmp/paseo-docker-images.png`, `/tmp/paseo-docker-networks.png`, `/tmp/paseo-docker-volumes.png`, `/tmp/paseo-docker-compose.png`. The fresh panel capture asserts the phantom confirm text count is zero.
- A fake Docker CLI exercised `connectLocal`, `containers`, `inspect`, the logs
  subscription (`ready` → `line` → `end`) and target CRUD through the actual RPC
  handlers.
- react-test-renderer rendered the Docker surface, settings screen, container
  detail, logs, images, networks and volumes with mocked Paseo hooks; none threw.

Live install: the plugin is installed and running on the Paseo daemon
(operator-reported, 2026-12-01). Not performed here: a live Docker daemon,
a real SSH target, or a browser screenshot; the host has no Docker CLI or
socket, and the operator is exercising those paths.
