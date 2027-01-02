import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { parse as parseToml } from './vendor/smol-toml/index.cjs';

export const DEFAULT_OPTIONS = Object.freeze({
  files: Object.freeze(['.mcp.json', '.agents/mcp_config.json', '.codex/config.toml']),
  searchParents: true,
  defaultToolLoading: 'on-demand',
  eagerServers: [],
  watchDebounceMs: 300,
  rescanIntervalMs: 10000,
  failedRetryMs: 60000,
  conflictPolicy: 'skip',
  conflictPrefix: 'proj',
  catalogDescriptionMaxLength: 0,
  toolCallTimeoutMs: 0,
  idleReleaseMs: 10 * 60 * 1000,
});

/** Merge user row config with defaults and sanitize types. */
export function resolveOptions(raw = {}) {
  const cfg = { ...DEFAULT_OPTIONS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const files = Array.isArray(cfg.files) ? cfg.files.filter((f) => typeof f === 'string' && f.trim()) : [];
  cfg.files = files.length ? [...new Set(files.map((f) => f.trim()))] : [...DEFAULT_OPTIONS.files];
  cfg.searchParents = cfg.searchParents !== false;
  cfg.defaultToolLoading = cfg.defaultToolLoading === 'eager' ? 'eager' : 'on-demand';
  cfg.eagerServers = Array.isArray(cfg.eagerServers) ? cfg.eagerServers.filter((s) => typeof s === 'string') : [];
  cfg.watchDebounceMs = Number.isFinite(cfg.watchDebounceMs) ? Math.max(50, cfg.watchDebounceMs) : 300;
  cfg.rescanIntervalMs = Number.isFinite(cfg.rescanIntervalMs) ? Math.max(1000, cfg.rescanIntervalMs) : 10000;
  cfg.failedRetryMs = Number.isFinite(cfg.failedRetryMs) ? Math.max(5000, cfg.failedRetryMs) : 60000;
  cfg.conflictPolicy = cfg.conflictPolicy === 'prefix' ? 'prefix' : 'skip';
  cfg.conflictPrefix = typeof cfg.conflictPrefix === 'string' && cfg.conflictPrefix ? cfg.conflictPrefix : 'proj';
  cfg.catalogDescriptionMaxLength = Number.isFinite(cfg.catalogDescriptionMaxLength) && cfg.catalogDescriptionMaxLength >= 4
    ? Math.floor(cfg.catalogDescriptionMaxLength) : 0;
  cfg.toolCallTimeoutMs = Number.isFinite(cfg.toolCallTimeoutMs) && cfg.toolCallTimeoutMs > 0
    ? Math.floor(cfg.toolCallTimeoutMs) : 0;
  cfg.idleReleaseMs = Number.isFinite(cfg.idleReleaseMs)
    ? (cfg.idleReleaseMs <= 0 ? 0 : Math.max(10000, Math.floor(cfg.idleReleaseMs)))
    : 10 * 60 * 1000;
  return cfg;
}

/** Deterministic JSON stringification (sorted object keys). */
export function stableStringify(value) {
  return JSON.stringify(sortValue(value));
}

/** Mask tokens, bearer credentials, and secret flags from strings shown in UI or logs. */
export function redactSecretText(text) {
  return String(text ?? '')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1')
    .replace(/(\/mcp\/)[^\s"'<>]+/gi, '$1…')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/((?:--)?[A-Za-z_-]*(?:token|secret|password|api[_-]?key|pat)\b[A-Za-z_-]*=)([^\s&"']+)/gi, '$1***')
    .replace(/\b(?:pat_|ghp_|gho_|sk-)[A-Za-z0-9_-]{8,}/g, '***');
}

// null selects stdio; an explicitly HTTP entry with no URL must not fall back to a command.
function httpTarget(entry) {
  if (entry.type === 'stdio') return null;
  const url = entry.url || entry.serverUrl || entry.httpUrl;
  if (typeof url === 'string' && url) return url.trim();
  return ['http', 'streamable-http', 'streamableHttp'].includes(entry.type) ? '' : null;
}

/** Match the configured Magpie router, not a server alias or a tool name. */
export function isMagpieHub(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const target = httpTarget(entry);
  if (target !== null) {
    try {
      const { protocol, pathname } = new URL(target);
      return (protocol === 'http:' || protocol === 'https:') && /^\/mcp\/magpie\/hub(?:\/[^/]+)?\/?$/.test(pathname);
    } catch { return false; }
  }
  const { command, args } = entry;
  return typeof command === 'string' && /(?:^|[\\/])magpie(?:\.exe)?$/i.test(command.trim()) &&
    Array.isArray(args) && args[0] === 'mcp' && args[1] === 'hub' &&
    typeof args[2] === 'string' && args[2].trim().length > 0;
}

/**
 * Human-readable, secret-free target summary for a project MCP entry.
 * HTTP URLs drop query/hash; stdio args mask secret flag values.
 */
export function summarizeTarget(entry, maxLength = 180) {
  if (!entry || typeof entry !== 'object') return '';
  const rawUrl = httpTarget(entry);
  if (rawUrl !== null) {
    // Magpie can put a capability in the router path. Show the origin, not credentials.
    try {
      const url = new URL(rawUrl);
      const pathname = url.pathname.startsWith('/mcp/') ? '/mcp/…' : url.pathname;
      return redactSecretText((url.origin + pathname).slice(0, maxLength));
    } catch { return '(invalid URL)'; }
  }
  if (typeof entry.command !== 'string') return '';
  if (isMagpieHub(entry)) return 'magpie mcp hub …'.slice(0, maxLength);
  const parts = [entry.command.trim()];
  if (Array.isArray(entry.args)) {
    let maskNext = false;
    for (const raw of entry.args) {
      if (raw === undefined || raw === null) continue;
      const a = String(raw);
      if (maskNext) { parts.push('***'); maskNext = false; continue; }
      if (/^--?[A-Za-z_-]*(token|secret|password|api[-_]?key|pat)\b[A-Za-z_-]*$/i.test(a)) {
        parts.push(a);
        maskNext = true;
        continue;
      }
      parts.push(redactSecretText(a));
    }
  }
  const joined = parts.join(' ');
  return joined.length > maxLength ? joined.slice(0, maxLength - 1) + '…' : joined;
}

function sortValue(v) {
  if (Array.isArray(v)) return v.map(sortValue);
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortValue(v[k]);
    return out;
  }
  return v;
}

function shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 6);
}

/** Convert a raw server key into a valid [A-Za-z0-9_-]{1,32} serverName. */
export function normalizeServerName(rawKey, takenRawByName) {
  let base = String(rawKey).trim().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
  if (!/[A-Za-z0-9]/.test(base)) base = `mcp-${base}`.replace(/-+$/, '');
  let candidate = base.slice(0, 32);
  if (takenRawByName) {
    if (candidate.length > 32 || (takenRawByName.has(candidate) && takenRawByName.get(candidate) !== rawKey)) {
      candidate = `${base.slice(0, 25)}-${shortHash(rawKey)}`;
    }
    while (takenRawByName.has(candidate) && takenRawByName.get(candidate) !== rawKey) {
      candidate = `${candidate.slice(0, 25)}-${shortHash(candidate)}`;
    }
    takenRawByName.set(candidate, rawKey);
  }
  return candidate.slice(0, 32);
}

/**
 * Wrap Windows non-.exe commands (wechatide, npx, uvx, .cmd/.bat) so bare spawn()
 * in official StdioClientTransport can execute them without shell resolution.
 */
export function wrapWindowsCommand(command, args, platform = process.platform, comSpec = process.env.ComSpec) {
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform !== 'win32') return { command, args: list };
  if (/\.exe$/i.test(command)) return { command, args: list };
  return {
    command: comSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', command, ...list],
  };
}

function toStringRecord(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

export function isDisabled(entry) {
  return entry?.disabled === true || entry?.enabled === false;
}

/**
 * Extract the server table from parsed JSON. Accepts { mcpServers: {...} },
 * { servers: {...} }, or a bare map of { name: entry }.
 */
export function extractServerTable(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Invalid MCP configuration');
  if (Object.hasOwn(doc, 'mcpServers')) return doc.mcpServers;
  if (Object.hasOwn(doc, 'servers')) return doc.servers;
  // Keep disable-only declarations and treat every service name as a data key.
  return Object.fromEntries(Object.entries(doc).filter(([, v]) =>
    v && typeof v === 'object' && !Array.isArray(v) &&
    (v.command || v.url || v.serverUrl || v.httpUrl || v.type || isDisabled(v)),
  ));
}

/**
 * Map JSON and Codex options to the shared connection settings.
 * Returns null when the entry is disabled or unrecognized.
 */
export function buildServerInput(rawKey, entry, configDir, options, serverName) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (isDisabled(entry)) return null;

  const loading = options.eagerServers.includes(rawKey) || options.eagerServers.includes(serverName)
    ? 'eager'
    : options.defaultToolLoading;

  const common = { serverName, toolLoading: loading, failOnStartupError: false };
  const timeout = entry.tool_timeout_sec * 1000;
  if (options.toolCallTimeoutMs) common.toolCallTimeoutMs = options.toolCallTimeoutMs;
  else if (Number.isFinite(timeout) && timeout > 0) common.toolCallTimeoutMs = Math.min(2147483647, Math.ceil(timeout));
  const startup = entry.startup_timeout_sec * 1000;
  if (Number.isFinite(startup) && startup > 0) common.startupTimeoutMs = Math.min(2147478647, Math.ceil(startup));
  if (options.catalogDescriptionMaxLength) common.catalogDescriptionMaxLength = options.catalogDescriptionMaxLength;
  if (Array.isArray(entry.enabled_tools)) common.enabledTools = entry.enabled_tools;
  const disabled = entry.disabled_tools ?? entry.disabledTools;
  if (Array.isArray(disabled)) common.disabledTools = disabled;

  const url = httpTarget(entry);
  if (url !== null) {
    if (!url) return null;
    return {
      ...common, transport: 'streamable-http', url,
      headers: toStringRecord(entry.http_headers ?? entry.headers),
    };
  }

  if (typeof entry.command !== 'string' || !entry.command.trim()) return null;
  const rawArgs = Array.isArray(entry.args) ? entry.args.filter((a) => a !== undefined && a !== null).map(String) : [];
  const wrapped = wrapWindowsCommand(entry.command.trim(), rawArgs);
  let cwd = configDir;
  if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
    cwd = path.isAbsolute(entry.cwd.trim()) ? entry.cwd.trim() : path.resolve(configDir, entry.cwd.trim());
  }
  return {
    ...common, transport: 'stdio', command: wrapped.command, args: wrapped.args,
    env: toStringRecord(entry.env), cwd,
  };
}

class SourceStatError extends Error {}

// All workspaces in a scan share the first stat of each path, including
// pending lookups. Keep access errors distinct from confirmed absence (null):
// callers decide how to handle the error; a new watcher can compare recovery.
export async function statIfPresent(file, samples) {
  const cached = samples?.get(file);
  if (cached) return cached.pending;
  const pending = fs.promises.stat(file).catch(err => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });
  const sample = { pending, info: undefined };
  samples?.set(file, sample);
  sample.info = await pending;
  return sample.info;
}

export function directoryIdentity(info) {
  return info?.isDirectory() ? `${info.dev}:${info.ino}` : null;
}

// Non-recursive watches need each parent between the search root and the
// configuration directory. Do not expand absolute paths or leave the root.
export function projectIntermediates(root, rel) {
  const parts = path.dirname(path.normalize(rel)).split(path.sep);
  if (parts.length < 2 || parts[0] === '..' || path.parse(rel).root) return [];
  const dirs = [];
  let dir = path.resolve(root);
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    dirs.push(dir);
  }
  return dirs;
}

// Watch each possible parent, including the parent of a not-yet-created hidden directory.
export async function findConfigFiles(startDir, fileNames, searchParents = true, onDirectory, samples) {
  const dirs = new Map();
  if (!startDir) return { files: [], dirs, roots: [] };
  const start = path.resolve(startDir);
  async function check(file, isolate) {
    try {
      return await statIfPresent(file, samples);
    } catch (err) {
      if (isolate && (err.syscall === 'stat' || Object.hasOwn(os.constants.errno, err.code))) {
        throw new SourceStatError(file, { cause: err });
      }
      throw err;
    }
  }
  // Without a Git boundary, never pick up configurations from unrelated ancestors.
  const roots = [start];
  if (searchParents) {
    let root = start;
    while (!await check(path.join(root, '.git'))) {
      const parent = path.dirname(root);
      if (root === parent) { roots.length = 1; break; }
      roots.push(parent);
      root = parent;
    }
  }
  const checked = new Map();
  function directory(dir) {
    if (!checked.has(dir)) checked.set(dir, check(dir, dir !== start).then((info) => {
      const identity = directoryIdentity(info);
      if (!identity) return false;
      dirs.set(dir, identity);
      onDirectory?.(dir, identity);
      return true;
    }));
    return checked.get(dir);
  }
  if (!await directory(start)) return { files: [], dirs, roots };
  // Picking an intermediate config can stop the search before the Git root.
  // Losing that boundary ends inheritance even if the config itself is unchanged.
  if (onDirectory && roots.length > 1) await directory(roots.at(-1));
  const files = await Promise.all(fileNames.map(async (rel) => {
    const parts = path.normalize(rel).split(path.sep);
    const normalized = parts.join('/');
    const nested = normalized === '.agents/mcp_config.json' || normalized === '.codex/config.toml';
    search: for (const root of roots) {
      if (nested && root === os.homedir()) continue; // User-wide settings are not project settings.
      const file = path.resolve(root, rel);
      const dir = path.dirname(file);
      const source = { rel, path: file, dir: nested ? root : dir };
      try {
        if (!await directory(root)) continue;
        if (onDirectory && parts.length > 2) {
          for (const parent of projectIntermediates(root, rel)) {
            if (!await directory(parent)) continue search;
          }
        }
        if (dir !== root && !await directory(dir)) continue;
        if ((await check(file, true))?.isFile()) return source;
      } catch (err) {
        if (!(err instanceof SourceStatError)) throw err;
        // An inaccessible nearer source is not absent. Stop only this search.
        return { ...source, unreadable: true };
      }
    }
  }));
  return { files: files.filter(Boolean), dirs, roots };
}

// Only Codex's MCP table is executable; unrelated sections can also contain commands or URLs.
export function parseConfigText(text, file = '') {
  const toml = path.extname(file).toLowerCase() === '.toml';
  const clean = text.replace(/^\uFEFF/, '');
  const doc = toml ? parseToml(clean) : JSON.parse(clean);
  const table = toml ? doc.mcp_servers ?? {} : extractServerTable(doc);
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('Invalid MCP server table');
  return Object.entries(table).map(([rawKey, entry]) => ({ rawKey, entry }));
}

/**
 * Diff mounted vs desired signatures: unchanged entries stay untouched;
 * changed/removed entries dispose; new/changed entries mount (respecting backoff).
 */
export function planReconcile(current, desired, failed, now, failedRetryMs) {
  const toDispose = [];
  for (const [name, rec] of current) {
    const d = desired.get(name);
    if (!d || d.signature !== rec.signature) toDispose.push(name);
  }
  const toMount = [];
  for (const [name, d] of desired) {
    const live = current.get(name);
    if (live && live.signature === d.signature) continue;
    const f = failed.get(name);
    if (f && f.signature === d.signature && now - f.lastAttemptAt < failedRetryMs) continue;
    toMount.push(name);
  }
  return { toDispose, toMount };
}
