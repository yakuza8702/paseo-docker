import { pinLocalArgv, pinLocalEnv } from './dind';
import { RemoteExec, runLocal, runLocalStream, sshTarget } from './ssh';
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export function assertRef(value, field) {
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`${field} is required`);
    const trimmed = value.trim();
    if (trimmed.length > 128)
        throw new Error(`${field} is too long (max 128 characters)`);
    if (!REF_RE.test(trimmed))
        throw new Error(`${field} contains illegal characters (letters, digits, _ . - only): ${trimmed}`);
    return trimmed;
}
const BIN_RE = /^(?!-)[A-Za-z0-9_./:\\-]+(?: (?!-)[A-Za-z0-9_./:\\-]+)*$/;
export function assertBin(value) {
    if (typeof value !== 'string' || value.trim() === '')
        return 'docker';
    const trimmed = value.trim();
    if (!BIN_RE.test(trimmed))
        throw new Error(`dockerBin contains illegal characters (letters, digits, and _ . / \\ : - plus interior spaces; it may not start with -): ${trimmed}`);
    return trimmed;
}
const IMAGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/;
export function assertImageRef(value, field) {
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`${field} is required`);
    const trimmed = value.trim();
    if (trimmed.length > 255)
        throw new Error(`${field} is too long (max 255 characters)`);
    if (!IMAGE_REF_RE.test(trimmed))
        throw new Error(`${field} contains illegal characters (letters, digits, and _ . : / @ - only): ${trimmed}`);
    return trimmed;
}
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export function assertName(value, field) {
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`${field} is required`);
    const trimmed = value.trim();
    if (trimmed.length > 128)
        throw new Error(`${field} is too long (max 128 characters)`);
    if (!NAME_RE.test(trimmed))
        throw new Error(`${field} contains illegal characters (letters, digits, _ . - only): ${trimmed}`);
    return trimmed;
}
export function parseJsonLines(text) {
    const trimmed = text.trim();
    if (trimmed === '')
        return [];
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed))
                return parsed.filter((item) => typeof item === 'object' && item !== null);
        }
        catch {
        }
    }
    const rows = [];
    for (const line of trimmed.split(/\r?\n/)) {
        const one = line.trim();
        if (one === '' || !one.startsWith('{'))
            continue;
        try {
            const parsed = JSON.parse(one);
            if (typeof parsed === 'object' && parsed !== null)
                rows.push(parsed);
        }
        catch {
        }
    }
    return rows;
}
function str(row, ...keys) {
    for (const key of keys) {
        const direct = row[key];
        if (typeof direct === 'string')
            return direct;
        const lower = row[key.toLowerCase()];
        if (typeof lower === 'string')
            return lower;
        const upper = row[key.toUpperCase()];
        if (typeof upper === 'string')
            return upper;
    }
    return '';
}
export function parseDockerSize(text) {
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]*)\s*$/.exec(text);
    if (match === null)
        return null;
    const value = Number(match[1]);
    const unit = (match[2] ?? '').toLowerCase();
    const scale = {
        '': 1,
        b: 1,
        kb: 1e3,
        kib: 1024,
        mb: 1e6,
        mib: 1024 ** 2,
        gb: 1e9,
        gib: 1024 ** 3,
        tb: 1e12,
        tib: 1024 ** 4,
        pb: 1e15,
        pib: 1024 ** 5,
    };
    const factor = scale[unit];
    if (factor === undefined)
        return null;
    return Math.round(value * factor);
}
export function parsePercent(text) {
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)\s*%\s*$/.exec(text);
    if (match === null)
        return null;
    return Number(match[1]);
}
export function parseIOPair(text) {
    const [left = '', right = ''] = text.split('/');
    return { rx: parseDockerSize(left), tx: parseDockerSize(right) };
}
function firstLine(stderr, stdout, code) {
    return (stderr.trim() || stdout.trim() || `exit code ${String(code)}`).split('\n')[0] ?? `exit code ${String(code)}`;
}
export function assertSince(value, field = 'since') {
    const usage = 'a duration (such as 30m, 2h, 1h30m, 1.5h), Unix seconds (such as 3600), or a timestamp with a time part (such as 2026-09-13T10:00:00)';
    if (typeof value !== 'string' || value.trim() === '')
        throw new Error(`${field} is required (${usage})`);
    const text = value.trim();
    if (text === '0' || /^(?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|s|m|h))+$/.test(text))
        return text;
    if (/^\d+$/.test(text))
        return text;
    if (/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.test(text))
        return text;
    throw new Error(`${field} not recognized: ${text} (supported: ${usage})`);
}
export function parseExitCode(status) {
    const match = /^\s*exited\s*\((\d+)\)/i.exec(status);
    if (match === null)
        return null;
    const code = Number(match[1]);
    return Number.isInteger(code) ? code : null;
}
const ATTENTION_RESTART_THRESHOLD = 3;
const ATTENTION_FRESH_MS = 120_000;
const ATTENTION_INSPECT_CAP = 300;
const ATTENTION_FRESH_BUDGET = 50;
const ATTENTION_INSPECT_BATCH = 40;
const ATTENTION_INSPECT_BYTES_PER_CONTAINER = 8 * 1024;
const ATTENTION_INSPECT_MIN_BATCH = 8;
function attentionInspectBatch(maxBytes) {
    const byBudget = Math.floor(maxBytes / ATTENTION_INSPECT_BYTES_PER_CONTAINER);
    return Math.min(ATTENTION_INSPECT_BATCH, Math.max(ATTENTION_INSPECT_MIN_BATCH, byBudget));
}
const FRESH_UP_RE = /^up (less than a second|\d+ seconds?|about a minute|\d+ minutes?)( \(|$)/i;
function freshStart(iso) {
    if (iso === null || iso === '')
        return false;
    const time = Date.parse(iso);
    return Number.isFinite(time) && Date.now() - time < ATTENTION_FRESH_MS;
}
export function deriveState(status) {
    const lower = status.toLowerCase();
    if (lower.startsWith('up')) {
        if (lower.includes('(paused)'))
            return 'paused';
        if (lower.includes('(restarting)'))
            return 'restarting';
        return 'running';
    }
    if (lower.startsWith('exited'))
        return 'exited';
    if (lower.startsWith('created'))
        return 'created';
    if (lower.startsWith('restarting'))
        return 'restarting';
    if (lower.startsWith('paused'))
        return 'paused';
    if (lower.startsWith('dead'))
        return 'dead';
    if (lower.startsWith('removal in progress'))
        return 'removing';
    return 'unknown';
}
export function deriveHealth(status) {
    const match = /\((healthy|unhealthy|health: starting)\)/i.exec(status);
    if (match === null)
        return null;
    const value = match[1].toLowerCase();
    return value === 'health: starting' ? 'starting' : value;
}
function parsePortToken(text) {
    const single = Number(text);
    if (Number.isInteger(single) && single > 0)
        return { port: single };
    const range = /^(\d+)-(\d+)$/.exec(text);
    if (range !== null)
        return { port: Number(range[1]), range: [Number(range[1]), Number(range[2])] };
    return null;
}
function hostIpDedupeKey(hostIp) {
    const trimmed = hostIp.trim();
    return trimmed === '' || trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '[::]' ? '*' : trimmed;
}
export function parsePorts(text) {
    const out = [];
    const seen = new Set();
    for (const raw of text.split(',')) {
        const item = raw.trim();
        if (item === '')
            continue;
        const arrow = item.split('->');
        if (arrow.length === 2) {
            const [hostPart = '', containerPart = ''] = arrow;
            const [containerPortText = '', protocol = 'tcp'] = containerPart.split('/');
            const containerToken = parsePortToken(containerPortText);
            if (containerToken === null)
                continue;
            const colonAt = hostPart.lastIndexOf(':');
            const hostPortText = colonAt >= 0 ? hostPart.slice(colonAt + 1) : hostPart;
            const hostToken = parsePortToken(hostPortText);
            const hostIp = colonAt >= 0 ? hostPart.slice(0, colonAt) : '';
            const key = `${hostIpDedupeKey(hostIp)}:${hostPortText}:${containerPortText}/${protocol}`;
            if (seen.has(key))
                continue;
            seen.add(key);
            out.push({
                ...(hostIp === '' ? {} : { hostIp }),
                ...(hostToken?.port !== undefined ? { hostPort: hostToken.port } : {}),
                ...(hostToken?.range !== undefined ? { hostPortRange: hostToken.range } : {}),
                containerPort: containerToken.port,
                ...(containerToken.range !== undefined ? { containerPortRange: containerToken.range } : {}),
                protocol,
            });
            continue;
        }
        const [containerPortText = '', protocol = 'tcp'] = item.split('/');
        const containerToken = parsePortToken(containerPortText);
        if (containerToken === null)
            continue;
        const key = `-:${containerPortText}/${protocol}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push({
            containerPort: containerToken.port,
            ...(containerToken.range !== undefined ? { containerPortRange: containerToken.range } : {}),
            protocol,
        });
    }
    return out;
}
export function parsePsJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'ID', 'Id');
        const status = str(row, 'Status');
        const labels = parseLabels(str(row, 'Labels'));
        return {
            id,
            shortId: id.slice(0, 12),
            name: str(row, 'Names', 'Name'),
            image: str(row, 'Image'),
            state: str(row, 'State') === '' ? deriveState(status) : str(row, 'State').toLowerCase(),
            status,
            health: deriveHealth(status),
            createdAt: str(row, 'CreatedAt') === '' ? null : str(row, 'CreatedAt'),
            runningFor: str(row, 'RunningFor'),
            ports: parsePorts(str(row, 'Ports')),
            networks: str(row, 'Networks').split(',').map((name) => name.trim()).filter((name) => name !== ''),
            composeProject: labels['com.docker.compose.project'] ?? null,
            composeService: labels['com.docker.compose.service'] ?? null,
            size: str(row, 'Size'),
            exitCode: parseExitCode(status),
        };
    });
}
export function suggestContainerNames(id, names) {
    const needle = id.trim().toLowerCase();
    if (needle === '')
        return [];
    const prefix = [];
    const contains = [];
    for (const name of names) {
        if (name === '')
            continue;
        const lower = name.toLowerCase();
        if (lower.startsWith(needle))
            prefix.push(name);
        else if (lower.includes(needle))
            contains.push(name);
    }
    return [...new Set([...prefix, ...contains])].slice(0, 3);
}
export function parseLabels(text) {
    const out = {};
    if (text.trim() === '')
        return out;
    for (const pair of text.split(',')) {
        const eq = pair.indexOf('=');
        if (eq <= 0)
            continue;
        out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
    }
    return out;
}
export function parseStatsJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'ID', 'Container', 'ContainerID');
        const mem = str(row, 'MemUsage');
        const [memUsedText = '', memLimitText = ''] = mem.split('/');
        const net = parseIOPair(str(row, 'NetIO'));
        const block = parseIOPair(str(row, 'BlockIO'));
        const pidsText = str(row, 'PIDs');
        const pids = pidsText.trim() === '' ? Number.NaN : Number(pidsText);
        return {
            id,
            shortId: id.slice(0, 12),
            name: str(row, 'Name'),
            cpuPercent: parsePercent(str(row, 'CPUPerc')),
            memPercent: parsePercent(str(row, 'MemPerc')),
            memUsed: parseDockerSize(memUsedText),
            memLimit: parseDockerSize(memLimitText),
            memUsage: mem.trim(),
            netRx: net.rx,
            netTx: net.tx,
            netIO: str(row, 'NetIO').trim(),
            blockRead: block.rx,
            blockWrite: block.tx,
            blockIO: str(row, 'BlockIO').trim(),
            pids: Number.isInteger(pids) ? pids : null,
        };
    });
}
const EVENT_ACTIONS = new Set(['start', 'die', 'stop', 'kill', 'oom', 'health_status', 'destroy', 'rename', 'update']);
function attr(attributes, key) {
    const value = attributes[key];
    return typeof value === 'string' ? value : '';
}
export function parseContainerEvent(line) {
    const text = line.trim();
    if (text === '' || !text.startsWith('{'))
        return null;
    let row;
    try {
        const parsed = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null)
            return null;
        row = parsed;
    }
    catch {
        return null;
    }
    const rawAction = (str(row, 'Action') || str(row, 'status')).trim();
    if (rawAction === '')
        return null;
    const base = (rawAction.split(':')[0] ?? '').trim().toLowerCase();
    if (!EVENT_ACTIONS.has(base))
        return null;
    const actor = asRecord(row.Actor);
    const attributes = asRecord(actor.Attributes);
    const name = attr(attributes, 'name');
    const exitText = attr(attributes, 'exitCode');
    const exitCode = exitText === '' ? Number.NaN : Number(exitText);
    const timeText = row.time;
    const time = typeof timeText === 'number' && Number.isFinite(timeText) ? timeText : null;
    const project = attributes['com.docker.compose.project'];
    return {
        action: rawAction,
        name: name !== '' ? name : str(actor, 'ID').slice(0, 12),
        image: attr(attributes, 'image'),
        composeProject: project === undefined ? null : String(project),
        time,
        exitCode: Number.isFinite(exitCode) ? exitCode : null,
    };
}
export function parseEventsJson(text) {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const event = parseContainerEvent(line);
        if (event !== null)
            out.push(event);
    }
    return out;
}
export function parseImagesJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'ID', 'Id');
        const repository = str(row, 'Repository') || '<none>';
        const tag = str(row, 'Tag') || '<none>';
        const sizeText = str(row, 'Size');
        return {
            id,
            shortId: id.replace(/^sha256:/, '').slice(0, 12),
            repository,
            tag,
            reference: `${repository}:${tag}`,
            size: parseDockerSize(sizeText),
            sizeText,
            createdAt: str(row, 'CreatedAt'),
            createdSince: str(row, 'CreatedSince'),
            dangling: repository === '<none>' && tag === '<none>',
        };
    });
}
export function parseImageInspectJson(text) {
    return parseJsonLines(text).map((row) => {
        const config = asRecord(row.Config);
        const rootfs = asRecord(row.RootFS);
        const labels = asRecord(config.Labels);
        const layers = Array.isArray(rootfs.Layers) ? rootfs.Layers.map(String) : [];
        const id = str(row, 'Id', 'ID');
        const size = typeof row.Size === 'number' ? row.Size : null;
        return {
            id,
            shortId: id.replace(/^sha256:/, '').slice(0, 12),
            repoTags: Array.isArray(row.RepoTags) ? row.RepoTags.map(String) : [],
            repoDigests: Array.isArray(row.RepoDigests) ? row.RepoDigests.map(String) : [],
            size,
            virtualSize: typeof row.VirtualSize === 'number' ? row.VirtualSize : null,
            created: typeof row.Created === 'string' ? row.Created : '',
            architecture: str(row, 'Architecture'),
            os: str(row, 'Os', 'OS'),
            entrypoint: Array.isArray(config.Entrypoint) ? config.Entrypoint.map(String).join(' ') : str(config, 'Entrypoint'),
            command: Array.isArray(config.Cmd) ? config.Cmd.map(String).join(' ') : str(config, 'Cmd'),
            workingDir: typeof config.WorkingDir === 'string' ? config.WorkingDir : '',
            user: typeof config.User === 'string' ? config.User : '',
            exposedPorts: Object.keys(asRecord(config.ExposedPorts)).sort(),
            volumes: Object.keys(asRecord(config.Volumes)).sort(),
            layers,
            layerCount: layers.length,
            labels: Object.fromEntries(Object.entries(labels).slice(0, 50).map(([k, v]) => [k, String(v)])),
        };
    });
}
export function parseImageHistoryJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'ID', 'Id');
        const sizeText = str(row, 'Size');
        const tags = str(row, 'Tags');
        return {
            id,
            shortId: id.replace(/^sha256:/, '').slice(0, 12),
            created: str(row, 'CreatedAt'),
            createdSince: str(row, 'CreatedSince'),
            createdBy: str(row, 'CreatedBy'),
            size: parseDockerSize(sizeText),
            sizeText,
            comment: str(row, 'Comment'),
            tags: tags === '' ? [] : tags.split(',').map((tag) => tag.trim()).filter((tag) => tag !== ''),
        };
    });
}
export function parseImageHistoryText(text) {
    const out = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trimEnd();
        const trimmed = line.trim();
        if (trimmed === '')
            continue;
        if (/^IMAGE\s+(CREATED|CREATED BY)/i.test(trimmed))
            continue;
        const head = /^(\S+)\s+(.+)$/.exec(trimmed);
        if (head === null)
            continue;
        const id = head[1];
        const rest = head[2];
        const sizeRe = /(\d+(?:\.\d+)?)\s*([kKmMgGtTpP]?[bB])/g;
        let last = null;
        let hit;
        while ((hit = sizeRe.exec(rest)) !== null)
            last = hit;
        if (last === null)
            continue;
        const beforeSize = rest.slice(0, last.index).trimEnd();
        const comment = rest.slice(last.index + last[0].length).trim();
        const createdSplit = /\s{2,}/.exec(beforeSize);
        const created = createdSplit === null ? beforeSize : beforeSize.slice(0, createdSplit.index).trim();
        const createdBy = createdSplit === null ? '' : beforeSize.slice(createdSplit.index).trim();
        const sizeText = last[0].trim();
        out.push({
            id,
            shortId: id.replace(/^sha256:/, '').slice(0, 12),
            created: '',
            createdSince: created,
            createdBy,
            size: parseDockerSize(sizeText),
            sizeText,
            comment,
            tags: [],
        });
    }
    return out;
}
function boolish(value) {
    if (typeof value === 'boolean')
        return value;
    if (typeof value === 'string')
        return value.trim().toLowerCase() === 'true';
    return false;
}
function stringMap(value) {
    return Object.fromEntries(Object.entries(asRecord(value)).map(([key, item]) => [key, String(item)]));
}
export function parseNetworksJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'ID', 'Id');
        return {
            id,
            shortId: id.slice(0, 12),
            name: str(row, 'Name'),
            driver: str(row, 'Driver'),
            scope: str(row, 'Scope'),
            internal: boolish(row.Internal),
            ipv6: boolish(row.IPv6),
        };
    });
}
export function parseNetworkInspectJson(text) {
    return parseJsonLines(text).map((row) => {
        const id = str(row, 'Id', 'ID');
        const ipam = asRecord(row.IPAM);
        const config = Array.isArray(ipam.Config) ? ipam.Config : [];
        const containers = asRecord(row.Containers);
        return {
            id,
            shortId: id.slice(0, 12),
            name: str(row, 'Name'),
            driver: str(row, 'Driver'),
            scope: str(row, 'Scope'),
            created: typeof row.Created === 'string' ? row.Created : '',
            internal: boolish(row.Internal),
            attachable: boolish(row.Attachable),
            ingress: boolish(row.Ingress),
            enableIpv6: boolish(row.EnableIPv6),
            subnets: config.map((item) => {
                const entry = asRecord(item);
                return { subnet: typeof entry.Subnet === 'string' ? entry.Subnet : '', gateway: typeof entry.Gateway === 'string' ? entry.Gateway : '' };
            }).filter((entry) => entry.subnet !== '' || entry.gateway !== ''),
            options: stringMap(row.Options),
            labels: stringMap(row.Labels),
            containers: Object.entries(containers).map(([key, value]) => {
                const item = asRecord(value);
                return {
                    id: key,
                    shortId: key.slice(0, 12),
                    name: typeof item.Name === 'string' ? item.Name : '',
                    ipv4: typeof item.IPv4Address === 'string' ? item.IPv4Address : '',
                    ipv6: typeof item.IPv6Address === 'string' ? item.IPv6Address : '',
                    mac: typeof item.MacAddress === 'string' ? item.MacAddress : '',
                };
            }),
        };
    });
}
export function parseSystemDfJson(text) {
    return parseJsonLines(text).map((row) => ({
        type: str(row, 'Type'),
        totalCount: typeof row.TotalCount === 'number' ? row.TotalCount : null,
        activeCount: typeof row.Active === 'number' ? row.Active : (typeof row.ActiveCount === 'number' ? row.ActiveCount : null),
        size: str(row, 'Size'),
        reclaimable: str(row, 'Reclaimable'),
    }));
}
export function parseVolumesJson(text) {
    return parseJsonLines(text).map((row) => ({
        name: str(row, 'Name'),
        driver: str(row, 'Driver'),
        scope: str(row, 'Scope'),
        mountpoint: str(row, 'Mountpoint'),
    }));
}
export function parseVolumeInspectJson(text) {
    return parseJsonLines(text).map((row) => ({
        name: str(row, 'Name'),
        driver: str(row, 'Driver'),
        scope: str(row, 'Scope'),
        mountpoint: str(row, 'Mountpoint'),
        created: typeof row.CreatedAt === 'string' ? row.CreatedAt : '',
        options: stringMap(row.Options),
        labels: stringMap(row.Labels),
    }));
}
export function parseInspectJson(text) {
    const parsed = parseJsonLines(text);
    return parsed.map((row) => {
        const state = asRecord(row.State);
        const config = asRecord(row.Config);
        const hostConfig = asRecord(row.HostConfig);
        const networkSettings = asRecord(row.NetworkSettings);
        const labels = asRecord(config.Labels);
        const mountsRaw = Array.isArray(row.Mounts) ? row.Mounts : [];
        const networksRaw = asRecord(networkSettings.Networks);
        const health = asRecord(state.Health);
        const healthLog = Array.isArray(health.Log) ? health.Log : [];
        const lastHealth = healthLog.length > 0 ? asRecord(healthLog[healthLog.length - 1]) : {};
        const id = str(row, 'Id', 'ID');
        const name = str(row, 'Name').replace(/^\//, '');
        return {
            id,
            shortId: id.slice(0, 12),
            name,
            image: str(config, 'Image'),
            imageId: str(row, 'Image'),
            state: str(state, 'Status') === '' ? 'unknown' : str(state, 'Status').toLowerCase(),
            status: str(state, 'Status'),
            health: typeof health.Status === 'string' ? health.Status : null,
            healthLogTail: typeof lastHealth.Output === 'string' ? lastHealth.Output.trim() : null,
            created: typeof row.Created === 'string' ? row.Created : null,
            startedAt: dockerTime(state.StartedAt),
            finishedAt: dockerTime(state.FinishedAt),
            exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
            oomKilled: state.OOMKilled === true,
            restartCount: typeof row.RestartCount === 'number' ? row.RestartCount : null,
            restartPolicy: typeof asRecord(hostConfig.RestartPolicy).Name === 'string' ? String(asRecord(hostConfig.RestartPolicy).Name) : null,
            platform: typeof row.Platform === 'string' ? row.Platform : '',
            pid: typeof state.Pid === 'number' ? state.Pid : null,
            ports: parseInspectPorts(networkSettings.Ports),
            mounts: mountsRaw.map((item) => {
                const mount = asRecord(item);
                return {
                    type: typeof mount.Type === 'string' ? mount.Type : '',
                    source: typeof mount.Source === 'string' ? mount.Source : '',
                    destination: typeof mount.Destination === 'string' ? mount.Destination : '',
                    mode: typeof mount.Mode === 'string' ? mount.Mode : '',
                    readWrite: mount.RW !== false,
                };
            }),
            networks: Object.entries(networksRaw).map(([name, value]) => {
                const net = asRecord(value);
                return { name, ip: typeof net.IPAddress === 'string' && net.IPAddress !== '' ? net.IPAddress : null };
            }),
            command: Array.isArray(config.Cmd) ? config.Cmd.map(String).join(' ') : str(config, 'Cmd'),
            entrypoint: Array.isArray(config.Entrypoint) ? config.Entrypoint.map(String).join(' ') : str(config, 'Entrypoint'),
            workingDir: typeof config.WorkingDir === 'string' ? config.WorkingDir : '',
            user: typeof config.User === 'string' ? config.User : '',
            composeProject: typeof labels['com.docker.compose.project'] === 'string' ? labels['com.docker.compose.project'] : null,
            composeService: typeof labels['com.docker.compose.service'] === 'string' ? labels['com.docker.compose.service'] : null,
            labels: Object.fromEntries(Object.entries(labels).slice(0, 50).map(([k, v]) => [k, String(v)])),
        };
    });
}
function asRecord(value) {
    return typeof value === 'object' && value !== null ? value : {};
}
function dockerTime(value) {
    if (typeof value !== 'string' || value === '')
        return null;
    if (value.startsWith('0001-01-01'))
        return null;
    return value;
}
export function parseInspectPorts(value) {
    const ports = asRecord(value);
    const out = [];
    for (const [key, mappings] of Object.entries(ports)) {
        const [containerPortText = '', protocol = 'tcp'] = key.split('/');
        const containerToken = parsePortToken(containerPortText);
        if (containerToken === null)
            continue;
        const containerPort = containerToken.port;
        const containerRange = containerToken.range === undefined ? {} : { containerPortRange: containerToken.range };
        const list = Array.isArray(mappings) ? mappings : [];
        if (list.length === 0) {
            out.push({ containerPort, ...containerRange, protocol });
            continue;
        }
        const seen = new Set();
        for (const item of list) {
            const map = asRecord(item);
            const hostIp = typeof map.HostIp === 'string' ? map.HostIp : '';
            const hostPortRaw = map.HostPort;
            const hostPortText = hostPortRaw === undefined || hostPortRaw === null ? '' : String(hostPortRaw);
            const hostToken = parsePortToken(hostPortText);
            const hostRange = hostToken === null || hostToken.range === undefined ? {} : { hostPortRange: hostToken.range };
            const dedupe = `${hostIp}:${hostPortText}`;
            if (seen.has(dedupe))
                continue;
            seen.add(dedupe);
            out.push({
                ...(hostIp === '' ? {} : { hostIp }),
                ...(hostToken === null ? {} : { hostPort: hostToken.port }),
                ...hostRange,
                containerPort,
                ...containerRange,
                protocol,
            });
        }
    }
    return out;
}
export class DockerApi {
    runner;
    bin;
    limits;
    constructor(runner, bin, limits) {
        this.runner = runner;
        this.bin = bin;
        this.limits = limits;
    }
    async probe() {
        const base = { bin: this.bin, target: this.runner.label, timedOut: false };
        try {
            const result = await this.runner.run([this.bin, 'version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
            if (result.code === 0) {
                return { ok: true, serverVersion: result.stdout.trim() || null, error: null, ...base };
            }
            if (result.timedOut) {
                return {
                    ok: false,
                    serverVersion: null,
                    error: `${this.bin} version timed out (no answer in 15 seconds)`,
                    ...base,
                    timedOut: true,
                };
            }
            const message = (result.stderr.trim() || result.stdout.trim() || `exit code ${String(result.code)}`).split('\n')[0];
            return { ok: false, serverVersion: null, error: message ?? 'unknown error', ...base };
        }
        catch (error) {
            return { ok: false, serverVersion: null, error: error instanceof Error ? error.message : String(error), ...base };
        }
    }
    assertComplete(result, what, alternative = undefined) {
        this.assertOk(result, what);
        if (result.truncated) {
            throw new Error(`${what} output${this.truncationHint(alternative)}`);
        }
    }
    truncationHint(alternative = undefined) {
        const limitKb = Math.round(this.limits.maxBytes / 1024);
        const suggest = alternative === undefined || alternative === ''
            ? 'raise "Output limit per command" (maxOutputKb)'
            : `${alternative}; or raise "Output limit per command" (maxOutputKb)`;
        return `truncated at the limit (target ${this.runner.label}, current limit ${limitKb} KB): the result is incomplete. ${suggest}, then retry`;
    }
    async listContainers(all) {
        const argv = [this.bin, 'ps', ...(all ? ['-a'] : []), '--no-trunc', '--format', '{{json .}}'];
        const result = await this.runner.run(argv, { timeoutMs: this.limits.timeoutMs, maxBytes: this.limits.maxBytes });
        this.assertComplete(result, 'list containers', 'pass all=false (running containers only, the default)');
        return parsePsJson(result.stdout);
    }
    async inspect(ids) {
        const safe = ids.map((id) => assertRef(id, 'container'));
        if (safe.length === 0)
            return [];
        const result = await this.runner.run([this.bin, 'inspect', ...safe], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read container details', 'read fewer container ids in batches');
        return parseInspectJson(result.stdout);
    }
    async attention(options) {
        const containers = await this.listContainers(true);
        const limit = Math.min(Math.max(Math.trunc(options?.limit ?? 100), 1), 500);
        const candidates = containers.filter((item) => {
            if (item.health === 'unhealthy')
                return true;
            if (item.state === 'restarting' || item.state === 'dead')
                return true;
            if (item.state === 'exited' && item.exitCode !== null && item.exitCode !== 0)
                return true;
            return false;
        });
        const candidateIds = new Set(candidates.map((item) => item.id));
        const supplemented = [];
        let droppedFresh = 0;
        for (const item of containers) {
            if (candidateIds.has(item.id))
                continue;
            if (!(item.state === 'running' && FRESH_UP_RE.test(item.status)))
                continue;
            if (supplemented.length >= ATTENTION_FRESH_BUDGET) {
                droppedFresh += 1;
                continue;
            }
            supplemented.push(item);
        }
        const picked = [...candidates, ...supplemented];
        if (picked.length === 0)
            return { items: [], total: 0, truncated: false, degraded: false };
        const inspectIds = [...candidates.slice(0, ATTENTION_INSPECT_CAP), ...supplemented].map((item) => item.id);
        const details = new Map();
        let uninspected = picked.length - inspectIds.length + droppedFresh;
        const batch = attentionInspectBatch(this.limits.maxBytes);
        for (let offset = 0; offset < inspectIds.length; offset += batch) {
            const chunk = inspectIds.slice(offset, offset + batch);
            try {
                for (const detail of await this.inspect(chunk))
                    details.set(detail.id, detail);
            }
            catch {
                uninspected += chunk.length;
            }
        }
        const degraded = uninspected > 0;
        const items = picked.map((item) => {
            const detail = details.get(item.id);
            const health = detail?.health ?? item.health;
            const exitCode = detail?.exitCode ?? item.exitCode;
            const oomKilled = detail?.oomKilled === true;
            const restartCount = detail?.restartCount ?? null;
            const reasons = [];
            if (health === 'unhealthy')
                reasons.push('unhealthy');
            if (item.state === 'restarting' || detail?.state === 'restarting') {
                reasons.push('restarting');
            }
            else if (restartCount !== null && restartCount >= ATTENTION_RESTART_THRESHOLD && freshStart(detail?.startedAt ?? null)) {
                reasons.push('restarting');
            }
            if (oomKilled)
                reasons.push('oom');
            else if (exitCode !== null && exitCode !== 0)
                reasons.push('exit-nonzero');
            if (item.state === 'dead' || detail?.state === 'dead')
                reasons.push('dead');
            return {
                id: item.id,
                shortId: item.shortId,
                name: item.name,
                image: item.image,
                state: detail?.state ?? item.state,
                health,
                status: item.status,
                reasons,
                exitCode,
                oomKilled,
                restartCount,
                startedAt: detail?.startedAt ?? null,
                finishedAt: detail?.finishedAt ?? null,
            };
        });
        const weight = (item) => {
            if (item.reasons.includes('oom'))
                return 0;
            if (item.reasons.includes('dead'))
                return 1;
            if (item.reasons.includes('unhealthy'))
                return 2;
            if (item.reasons.includes('restarting'))
                return 3;
            return 4;
        };
        const at = (item) => {
            const iso = item.finishedAt ?? item.startedAt;
            if (typeof iso !== 'string' || iso === '')
                return 0;
            const time = Date.parse(iso);
            return Number.isFinite(time) ? time : 0;
        };
        const sorted = items
            .filter((item) => item.reasons.length > 0)
            .sort((a, b) => weight(a) - weight(b) || at(b) - at(a) || a.name.localeCompare(b.name));
        return { items: sorted.slice(0, limit), total: sorted.length, truncated: sorted.length > limit, degraded };
    }
    async stats(ids) {
        const safe = ids.map((id) => assertRef(id, 'container'));
        const result = await this.runner.run(this.statsArgv(safe, false), {
            timeoutMs: Math.max(this.limits.timeoutMs, 20_000),
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read container stats', 'pass explicit ids (docker_stats ids) instead of all containers');
        return parseStatsJson(result.stdout);
    }
    async statsStream(ids, handlers, signal) {
        const safe = ids.map((id) => assertRef(id, 'container'));
        return await this.runner.stream(this.statsArgv(safe, true), handlers, signal);
    }
    statsArgv(ids, stream) {
        return [this.bin, 'stats', ...(stream ? [] : ['--no-stream']), '--format', '{{json .}}', ...ids];
    }
    async eventsStream(handlers, signal) {
        return await this.runner.stream(this.eventsArgv({}), handlers, signal);
    }
    async events(since) {
        const result = await this.runner.run(this.eventsArgv({ since, until: new Date().toISOString() }), {
            timeoutMs: Math.max(this.limits.timeoutMs, 30_000),
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read container events', 'narrow the since window (such as 10m)');
        return parseEventsJson(result.stdout);
    }
    eventsArgv(options) {
        const since = options.since === undefined ? '' : options.since.trim();
        const until = options.until === undefined ? '' : options.until.trim();
        return [
            this.bin,
            'events',
            ...(since === '' ? [] : ['--since', since]),
            ...(until === '' ? [] : ['--until', until]),
            '--format', '{{json .}}',
            '--filter', 'type=container',
        ];
    }
    async images() {
        const result = await this.runner.run([this.bin, 'images', '--format', '{{json .}}'], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'list images', 'the agent surface has no pagination; this is the full image list for the target');
        return parseImagesJson(result.stdout);
    }
    async imageInspect(ref) {
        const safe = assertImageRef(ref, 'image');
        const result = await this.runner.run([this.bin, 'image', 'inspect', safe], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read image details');
        const detail = parseImageInspectJson(result.stdout)[0];
        if (detail === undefined)
            throw new Error(`image not found or output could not be parsed: ${safe}`);
        let history = [];
        let historyError = null;
        try {
            const jsonAttempt = await this.runner.run([this.bin, 'history', '--no-trunc', '--format', '{{json .}}', safe], {
                timeoutMs: this.limits.timeoutMs,
                maxBytes: this.limits.maxBytes,
            });
            if (jsonAttempt.code === 0) {
                history = parseImageHistoryJson(jsonAttempt.stdout);
                if (history.length === 0)
                    history = parseImageHistoryText(jsonAttempt.stdout);
                if (jsonAttempt.truncated)
                    historyError = `build history${this.truncationHint()}`;
            }
            else {
                const plainAttempt = await this.runner.run([this.bin, 'history', '--no-trunc', safe], {
                    timeoutMs: this.limits.timeoutMs,
                    maxBytes: this.limits.maxBytes,
                });
                if (plainAttempt.code === 0) {
                    history = parseImageHistoryText(plainAttempt.stdout);
                    if (plainAttempt.truncated)
                        historyError = `build history${this.truncationHint()}`;
                }
                else {
                    historyError = firstLine(plainAttempt.stderr, plainAttempt.stdout, plainAttempt.code);
                }
            }
        }
        catch (error) {
            historyError = error instanceof Error ? error.message : String(error);
        }
        return { ref: safe, detail, history, historyError };
    }
    async imageRemove(ref) {
        const safe = assertImageRef(ref, 'image');
        const result = await this.runner.run([this.bin, 'image', 'rm', safe], {
            timeoutMs: Math.max(this.limits.timeoutMs, 60_000),
            maxBytes: 64 * 1024,
        });
        if (result.code !== 0) {
            const message = firstLine(result.stderr, result.stdout, result.code);
            const inUse = /image is being used|conflict|must be forced|being used by/i.test(message);
            const hint = inUse ? ' (the image is still referenced by a container or child image: remove those containers first; to force removal, run docker image rm -f in a terminal)' : '';
            throw new Error(`remove image ${safe} failed: ${message}${hint}`);
        }
        return { ref: safe, message: result.stdout.trim() || 'ok' };
    }
    async imagePrune() {
        const result = await this.runner.run([this.bin, 'image', 'prune', '-f'], {
            timeoutMs: Math.max(this.limits.timeoutMs, 120_000),
            maxBytes: 256 * 1024,
            keepTail: true,
        });
        this.assertOk(result, 'prune dangling images');
        return { message: result.stdout.trim() || 'ok' };
    }
    async networks() {
        const result = await this.runner.run([this.bin, 'network', 'ls', '--format', '{{json .}}'], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'list networks', 'the agent surface has no pagination; this is the full network list for the target');
        return parseNetworksJson(result.stdout);
    }
    async networkInspect(name) {
        const safe = assertName(name, 'network');
        const result = await this.runner.run([this.bin, 'network', 'inspect', safe], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read network details');
        const detail = parseNetworkInspectJson(result.stdout)[0];
        if (detail === undefined)
            throw new Error(`network not found or output could not be parsed: ${safe}`);
        return { name: safe, detail };
    }
    async networkRemove(name) {
        const safe = assertName(name, 'network');
        const result = await this.runner.run([this.bin, 'network', 'rm', safe], {
            timeoutMs: Math.max(this.limits.timeoutMs, 60_000),
            maxBytes: 64 * 1024,
        });
        if (result.code !== 0) {
            const message = firstLine(result.stderr, result.stdout, result.code);
            const inUse = /active endpoints|has active endpoints|in use/i.test(message);
            const hint = inUse ? ' (containers are still attached to this network: disconnect or remove them first; this plugin does not disconnect networks)' : '';
            throw new Error(`remove network ${safe} failed: ${message}${hint}`);
        }
        return { name: safe, message: result.stdout.trim() || 'ok' };
    }
    async networkPrune() {
        const result = await this.runner.run([this.bin, 'network', 'prune', '-f'], {
            timeoutMs: Math.max(this.limits.timeoutMs, 120_000),
            maxBytes: 256 * 1024,
            keepTail: true,
        });
        this.assertOk(result, 'prune unused networks');
        return { message: result.stdout.trim() || 'ok' };
    }
    async disk() {
        const result = await this.runner.run([this.bin, 'system', 'df', '--format', '{{json .}}'], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read disk usage');
        return parseSystemDfJson(result.stdout);
    }
    async volumes() {
        const result = await this.runner.run([this.bin, 'volume', 'ls', '--format', '{{json .}}'], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'list volumes', 'the agent surface has no pagination; this is the full volume list for the target');
        return parseVolumesJson(result.stdout);
    }
    async volumeInspect(name) {
        const safe = assertName(name, 'volume');
        const result = await this.runner.run([this.bin, 'volume', 'inspect', safe], {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
        });
        this.assertComplete(result, 'read volume details');
        const detail = parseVolumeInspectJson(result.stdout)[0];
        if (detail === undefined)
            throw new Error(`volume not found or output could not be parsed: ${safe}`);
        return { name: safe, detail };
    }
    async volumeRemove(name) {
        const safe = assertName(name, 'volume');
        const result = await this.runner.run([this.bin, 'volume', 'rm', safe], {
            timeoutMs: Math.max(this.limits.timeoutMs, 60_000),
            maxBytes: 64 * 1024,
        });
        if (result.code !== 0) {
            const message = firstLine(result.stderr, result.stdout, result.code);
            const inUse = /volume is in use|in use/i.test(message);
            const hint = inUse ? ' (the volume is still used by a container: stop or remove that container first)' : '';
            throw new Error(`remove volume ${safe} failed: ${message}${hint}`);
        }
        return { name: safe, message: result.stdout.trim() || 'ok' };
    }
    async volumePrune() {
        const result = await this.runner.run([this.bin, 'volume', 'prune', '-f'], {
            timeoutMs: Math.max(this.limits.timeoutMs, 120_000),
            maxBytes: 256 * 1024,
            keepTail: true,
        });
        this.assertOk(result, 'prune unused volumes');
        return { message: result.stdout.trim() || 'ok' };
    }
    async pullStream(ref, handlers, signal) {
        const safe = assertImageRef(ref, 'image');
        return await this.runner.stream([this.bin, 'pull', safe], handlers, signal);
    }
    async pull(ref, timeoutMs) {
        const safe = assertImageRef(ref, 'image');
        const result = await this.runner.run([this.bin, 'pull', safe], {
            timeoutMs: Math.min(Math.max(timeoutMs ?? 600_000, 10_000), 1_800_000),
            maxBytes: this.limits.maxBytes,
            keepTail: true,
        });
        if (result.timedOut) {
            throw new Error(`pull ${safe} timed out after ${String(Math.round(result.durationMs / 1000))}s; the image was not pulled. Raise timeoutSec and retry, or watch the progress stream on the images page`);
        }
        const text = result.stdout + (result.stderr === '' ? '' : (result.stdout === '' ? '' : '\n') + result.stderr);
        return { ref: safe, code: result.code, text, truncated: result.truncated, durationMs: result.durationMs };
    }
    async logs(id, options) {
        const safe = assertRef(id, 'container');
        const result = await this.runner.run(this.logsArgv(safe, options, false), {
            timeoutMs: this.limits.timeoutMs,
            maxBytes: this.limits.maxBytes,
            keepTail: true,
        });
        this.assertOk(result, 'read container logs');
        const text = result.stdout + (result.stderr === '' ? '' : (result.stdout === '' ? '' : '\n') + result.stderr);
        return { id: safe, text, truncated: result.truncated };
    }
    async logsStream(id, options, handlers, signal) {
        const safe = assertRef(id, 'container');
        return await this.runner.stream(this.logsArgv(safe, options, true), handlers, signal);
    }
    async logsGrep(id, options) {
        const safe = assertRef(id, 'container');
        if (typeof options.pattern !== 'string' || options.pattern === '')
            throw new Error('pattern is required (the literal substring or regular expression to search)');
        if (options.pattern.length > 512)
            throw new Error('pattern is too long (max 512 characters)');
        const useRegexp = options.regexp === true;
        const ignoreCase = options.ignoreCase === true;
        let testLine;
        if (useRegexp) {
            let re;
            try {
                re = new RegExp(options.pattern, ignoreCase ? 'i' : '');
            }
            catch (error) {
                throw new Error(`invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
            }
            testLine = (line) => {
                const match = re.exec(line);
                return match === null ? null : match[0];
            };
        }
        else {
            const needle = ignoreCase ? options.pattern.toLowerCase() : options.pattern;
            testLine = (line) => {
                const hay = ignoreCase ? line.toLowerCase() : line;
                const at = hay.indexOf(needle);
                return at === -1 ? null : line.slice(at, at + needle.length);
            };
        }
        const contextLines = Math.min(Math.max(Math.trunc(options.context ?? 2), 0), 20);
        const limit = Math.min(Math.max(Math.trunc(options.limit ?? 200), 1), 500);
        const tailOverride = typeof options.tail === 'number' && Number.isInteger(options.tail) && options.tail > 0
            ? String(Math.min(options.tail, 5000))
            : 'all';
        const argv = this.logsArgv(safe, {
            timestamps: options.timestamps !== false,
            ...(typeof options.since === 'string' && options.since.trim() !== '' ? { since: options.since.trim() } : {}),
            ...(typeof options.until === 'string' && options.until.trim() !== '' ? { until: options.until.trim() } : {}),
        }, false, tailOverride);
        const scanBytes = Math.min(Math.max(this.limits.maxBytes, 8 * 1024 * 1024), 32 * 1024 * 1024);
        const result = await this.runner.run(argv, {
            timeoutMs: Math.max(this.limits.timeoutMs, 60_000),
            maxBytes: scanBytes,
            keepTail: true,
            lineAlign: true,
        });
        this.assertOk(result, 'search container logs');
        const splitChunk = (text) => {
            const lines = text.split('\n');
            if (lines.length > 0 && lines[lines.length - 1] === '')
                lines.pop();
            return lines;
        };
        const rows = [
            ...splitChunk(result.stdout).map((text) => ({ text, stream: 'out' })),
            ...splitChunk(result.stderr).map((text) => ({ text, stream: 'err' })),
        ];
        const hitIndexes = [];
        for (let i = 0; i < rows.length; i++) {
            if (testLine(rows[i].text) !== null)
                hitIndexes.push(i);
        }
        const limited = hitIndexes.length > limit;
        const keptHits = hitIndexes.slice(0, limit);
        const take = new Set<number>();
        const hitSet = new Set(keptHits);
        for (const idx of keptHits) {
            for (let j = Math.max(0, idx - contextLines); j <= Math.min(rows.length - 1, idx + contextLines); j++)
                take.add(j);
        }
        const lines = [...take]
            .sort((a, b) => a - b)
            .map((j) => {
            const row = rows[j];
            return {
                seq: j + 1,
                stream: row.stream,
                text: row.text,
                hit: hitSet.has(j),
                highlight: hitSet.has(j) ? testLine(row.text) : null,
            };
        });
        return {
            id: safe,
            matched: hitIndexes.length,
            scanned: rows.length,
            returned: lines.length,
            limited,
            truncated: result.truncated,
            contextLines,
            lines,
        };
    }
    logsArgv(id, options, follow, tailOverride = undefined) {
        const min = follow ? 0 : 1;
        const tail = tailOverride ?? String(Math.min(Math.max(Math.trunc(options?.tail ?? 200), min), 5000));
        return [
            this.bin,
            'logs',
            ...(follow ? ['--follow'] : []),
            '--tail',
            tail,
            ...(options?.timestamps === true ? ['--timestamps'] : []),
            ...(typeof options?.since === 'string' && options.since.trim() !== '' ? ['--since', options.since.trim()] : []),
            ...(typeof options?.until === 'string' && options.until.trim() !== '' ? ['--until', options.until.trim()] : []),
            id,
        ];
    }
    async action(request) {
        const safe = assertRef(request.id, 'container');
        const map = {
            start: ['start'],
            stop: ['stop'],
            restart: ['restart'],
            remove: ['rm'],
        };
        const sub = map[request.action];
        const result = await this.runner.run([this.bin, ...sub, safe], {
            timeoutMs: Math.max(this.limits.timeoutMs, 60_000),
            maxBytes: 64 * 1024,
        });
        if (result.code !== 0) {
            const message = firstLine(result.stderr, result.stdout, result.code);
            const hint = request.action === 'remove' && /running/i.test(message) ? ' (the container is still running: stop it before removing)' : '';
            throw new Error(`${request.action} ${safe} failed: ${message}${hint}`);
        }
        return { id: safe, action: request.action, message: result.stdout.trim() || 'ok' };
    }
    async exec(id, command, timeoutMs) {
        const safe = assertRef(id, 'container');
        if (typeof command !== 'string' || command.trim() === '')
            throw new Error('command is required');
        if (command.length > 8000)
            throw new Error('command is too long (max 8000 characters)');
        const result = await this.runner.run([this.bin, 'exec', safe, 'sh', '-c', command], {
            timeoutMs: Math.min(Math.max(timeoutMs ?? 30_000, 1_000), 120_000),
            maxBytes: this.limits.maxBytes,
        });
        if (result.timedOut)
            throw new Error(`exec timed out after ${String(Math.round(result.durationMs / 1000))}s: ${safe}`);
        return {
            id: safe,
            command,
            code: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            truncated: result.truncated,
            durationMs: result.durationMs,
        };
    }
    assertOk(result, what) {
        if (result.code === 0)
            return;
        throw new Error(`${what} failed (${this.runner.label}): ${firstLine(result.stderr, result.stdout, result.code)}`);
    }
}
const DIAGNOSTIC_COMMANDS = new Set(['version', 'ps', 'inspect', 'stats', 'events', 'images', 'history', 'logs']);
const DIAGNOSTIC_SUBCOMMANDS = new Set(['image inspect', 'network ls', 'network inspect', 'system df', 'volume ls', 'volume inspect']);
const CHANGE_COMMANDS = new Set(['start', 'stop', 'restart', 'rm', 'pull']);
const CHANGE_SUBCOMMANDS = new Set(['image rm', 'image prune', 'network rm', 'network prune', 'volume rm', 'volume prune']);

export function createRunner(options) {
    const { target, remote, logger } = options;
    const signal = options.signal;
    const withSignal = (runOptions) => {
        const merged = runOptions?.signal ?? signal;
        return merged === undefined ? (runOptions ?? {}) : { ...runOptions, signal: merged };
    };
    if (target.kind === 'local') {
        const pin = options.localPin;
        const wrap = (argv) => pin === undefined ? argv : pinLocalArgv(argv, pin);
        const env = pin === undefined ? process.env : pinLocalEnv(pin);
        return {
            label: `local (${target.name})`,
            run: (argv, runOptions) => runLocal(wrap(argv), { ...withSignal(runOptions), env }),
            stream: (argv, handlers, signal_) => runLocalStream(wrap(argv), handlers, signal_, env),
        };
    }
    const spec = target.spec;
    if (spec === undefined)
        throw new Error(`target ${target.name} has no SSH spec`);
    // Apply this at the SSH transport boundary for RPCs, tools and streams.
    const checkCommand = (argv) => {
        if (options.authorizeSsh === undefined) return;
        const [, command, subcommand] = argv;
        const pair = `${command} ${subcommand}`;
        if (DIAGNOSTIC_COMMANDS.has(command) || DIAGNOSTIC_SUBCOMMANDS.has(pair)) return;
        if (command === 'exec') {
            options.authorizeSsh('allowExec');
        } else if (CHANGE_COMMANDS.has(command) || CHANGE_SUBCOMMANDS.has(pair)) {
            options.authorizeSsh('allowMutations');
        } else {
            throw new Error(`Unsupported Docker command for SSH target "${target.name}": ${command}`);
        }
    };
    return {
        label: `${sshTarget(spec)} (${target.name})`,
        run: async (argv, runOptions) => {
            checkCommand(argv);
            return await remote.run(spec, argv, withSignal(runOptions));
        },
        stream: async (argv, handlers, signal_) => {
            checkCommand(argv);
            return await remote.stream(spec, argv, handlers, signal_);
        },
    };
}
export function createRemoteExec(logger, store, options) {
    return new RemoteExec(logger, store, options ?? {});
}
