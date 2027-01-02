import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as mcpClient from '@deepseek-ai/dsh-mcp-client';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  resolveOptions,
  stableStringify,
  normalizeServerName,
  findConfigFiles,
  projectIntermediates,
  directoryIdentity,
  statIfPresent,
  parseConfigText,
  isDisabled,
  isMagpieHub,
  buildServerInput,
  redactSecretText,
  summarizeTarget,
} from './core.js';

export const name = 'magpie-project-mcp';

const STATUS_API_PATH = '/magpie-project-mcp/api/status';
const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_LENGTH = 12;
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60000;
const STARTUP_TIMEOUT_MS = 45000;
const CLOSE_TIMEOUT_MS = 12000;
const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000];
const CATALOG_COOLDOWN_MS = 250;
const MAX_CATALOG_READS = 4;

class ProjectConfigError extends Error {
  constructor() { super('Unable to read project MCP configuration'); }
}

function errText(err) {
  if (!err) return 'unknown error';
  return err instanceof Error ? err.message : String(err);
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]);
}

function withTimeoutReject(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label || `timed out after ${ms}ms`)), ms); }),
  ]);
}

/** Public tool name using the exact same naming contract as official dsh-mcp-client. */
function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, '_');
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized;
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/** Match official scrubbedParentEnv: keep PATH/locale/proxy vars, drop credentials & DSH_*; explicit config env merges last. */
function buildChildEnv(extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key)) continue;
    if (key.toUpperCase().startsWith('DSH_')) continue;
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') continue;
    env[key] = value;
  }
  return { ...env, ...(extra || {}) };
}

/** Load the MCP SDK from the exact same physical node_modules package used by official dsh-mcp-client. */
let sdkPromise = null;
function getSdk() {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    let mod = null;
    let stdioMod = null;
    let validators = null;
    let urlErr = null;
    try {
      const mcpClientUrl = import.meta.resolve('@deepseek-ai/dsh-mcp-client');
      const pkgRootUrl = new URL('../', mcpClientUrl);
      const hubUrl = new URL('../../', pkgRootUrl);
      [mod, stdioMod, validators] = await Promise.all([
        import(new URL('@modelcontextprotocol/client/dist/index.mjs', hubUrl).href),
        import(new URL('@modelcontextprotocol/client/dist/stdio.mjs', hubUrl).href),
        import(new URL('@modelcontextprotocol/client/dist/validators/ajv.mjs', hubUrl).href),
      ]);
    } catch (err) {
      urlErr = err;
    }
    if (!mod?.Client) {
      try {
        [mod, stdioMod, validators] = await Promise.all([
          import('@modelcontextprotocol/client'),
          import('@modelcontextprotocol/client/stdio'),
          import('@modelcontextprotocol/client/validators/ajv'),
        ]);
      } catch (bareErr) {
        throw new Error(`failed to load @modelcontextprotocol/client: ${errText(urlErr || bareErr)}`);
      }
    }
    if (!mod.Client || !mod.StreamableHTTPClientTransport || !stdioMod?.StdioClientTransport || !validators?.AjvJsonSchemaValidator) {
      throw new Error('MCP SDK exports missing a client, transport or output validator');
    }
    // SDK 2.2 treats a repeated page with an unchanged cursor as a successful
    // end of the list. Inspect the public request result before aggregation
    // hides the stall; the SDK still handles paging, filtering and caching.
    class CatalogClient extends mod.Client {
      #previousTools;

      request(message, ...args) {
        const reply = super.request(message, ...args);
        if (message.method !== 'tools/list') return reply;
        return reply.then(page => {
          const cursor = message.params?.cursor;
          if (cursor !== undefined && cursor === page.nextCursor && isDeepStrictEqual(page.tools, this.#previousTools)) {
            throw new Error('MCP tool list pagination stalled');
          }
          this.#previousTools = page.tools;
          return page;
        });
      }

      // Each connection has at most one walk in progress. Do not retain the
      // page after a failed walk or compare it with a subsequent refresh.
      async listTools(...args) {
        try { return await super.listTools(...args); }
        finally { this.#previousTools = undefined; }
      }
    }
    return {
      Client: CatalogClient,
      AjvJsonSchemaValidator: validators.AjvJsonSchemaValidator,
      ProtocolError: mod.ProtocolError,
      SdkErrorCode: mod.SdkErrorCode,
      SdkHttpError: mod.SdkHttpError,
      StreamableHTTPClientTransport: mod.StreamableHTTPClientTransport,
      StdioClientTransport: stdioMod.StdioClientTransport,
    };
  })();
  return sdkPromise;
}

// AJV looks up a named schema by $id before compiling it. A refreshed tool
// can keep that ID but change its contract. Share checks only for the same
// live schema object; calls already sent keep their original validator.
function outputValidators({ AjvJsonSchemaValidator }) {
  const anonymous = new AjvJsonSchemaValidator();
  const named = new WeakMap();
  return {
    getValidator(schema) {
      if (typeof schema.$id !== 'string') return anonymous.getValidator(schema);
      if (!named.has(schema)) named.set(schema, new AjvJsonSchemaValidator().getValidator(schema));
      return named.get(schema);
    },
  };
}

export function apply(ctx, rawConfig = {}) {
  const options = resolveOptions(rawConfig);
  const states = new Map();
  /** Same source, configured name and resolved settings (including the public name). */
  const pools = new Map();
  const watchers = new Map(); // directory -> one watcher with all interested sessions
  const watchNames = new Set(options.files.flatMap((file) => file.toLowerCase().split(/[\\/]/)));
  if (options.searchParents) watchNames.add('.git');
  const pendingAgents = new Set();
  let scanTask = Promise.resolve();
  let scanQueued = false;
  let disposed = false;

  const safeWarn = (msg) => { try { ctx.logger.warn(msg); } catch {} };
  const safeInfo = (msg) => { try { ctx.logger.info(msg); } catch {} };

  // The calling context determines the registry layer. Never substitute the
  // plugin context when a per-session service is temporarily unavailable.
  function getToolsSvc(state) {
    try { return state.agent.ctx.get('tools'); } catch (err) {
      safeWarn(`magpie-project-mcp: registry unavailable: ${redactSecretText(errText(err))}`);
      return null;
    }
  }

  function describeMaxLen() {
    return options.catalogDescriptionMaxLength > 0 ? options.catalogDescriptionMaxLength : 160;
  }

  function summarizeTool(description) {
    const [first = ''] = String(description || '').trim().split('\n', 1);
    const line = first.replaceAll(/\s+/g, ' ').trim();
    const max = describeMaxLen();
    if (line.length <= max) return line;
    return line.slice(0, Math.max(1, max - 3)) + '...';
  }

  function buildCatalogPrompt(pool, serverName, loaderPublicName) {
    // Catalogues are shared and replaced as a unit on connect and tools/list_changed.
    if (pool.tools.size && pool.prompt !== null) return pool.prompt;
    const parts = [];
    if (pool.instructionsText) parts.push(pool.instructionsText);
    if (pool.tools.size > 0) {
      const lines = [...pool.tools.keys()]
        .sort()
        .map((rawName) => {
          const summary = summarizeTool(pool.tools.get(rawName).description);
          return summary === '' ? `- ${rawName}` : `- ${rawName}: ${summary}`;
        });
      parts.push([
        `### On-demand tools from MCP server ${serverName}`,
        `These tools are not in your tool list. Before calling one, load it with ${loaderPublicName}.`,
        lines.join('\n'),
      ].join('\n\n'));
    } else if (pool.status !== 'connected' && pool.status !== 'sleeping') {
      parts.push(`### On-demand tools from MCP server ${serverName}\n\nTool list is not available yet (status: ${pool.status}). Call ${loaderPublicName} once to connect and load tools.`);
    }
    const prompt = parts.join('\n\n');
    if (pool.tools.size) pool.prompt = prompt;
    return prompt;
  }

  // ---------------------------------------------------------------------------
  // Pool connection lifecycle
  // ---------------------------------------------------------------------------

  function createPool(key, serverName, resolved, meta) {
    return {
      key,
      serverName,
      resolved,
      loaderName: resolved.toolLoading === 'eager' ? null : publicToolName(serverName, 'load_tools'),
      meta: { ...meta, transport: resolved.transport, toolLoading: resolved.toolLoading },
      client: null,
      transport: null,
      generationAbort: null,
      status: 'connecting', // connecting | connected | reconnecting | failed | sleeping
      error: null,
      attempt: 0,
      nextAttempt: 0,
      connectedAt: 0,
      sleepingAt: 0,
      tools: new Map(), // raw name -> options shared by sessions with the same contract
      displayTools: null,
      prompt: null,
      listChanged: false,
      listTimer: null,
      nextListAt: 0,
      listDelay: CATALOG_COOLDOWN_MS,
      catalogStale: false,
      instructionsRaw: '',
      instructionsText: '',
      lastUsedAt: Date.now(),
      inFlight: 0,
      requests: new Set(),
      draining: new Set(),
      waking: null,
      refreshing: null,
      manualRefresh: null,
      retryTimer: null,
      nextRetryAtMs: 0,
      lastAutoRetryAt: 0,
      lastManualRetryAt: 0,
      closeChain: Promise.resolve(),
      closing: false,
      retired: false,
      everConnected: false,
      subscribers: new Set(),
    };
  }

  async function closeSpecificClient(client, transport, genAbort) {
    try {
      genAbort?.abort();
      if (client) client.onclose = undefined;
      // While the SDK probes the protocol, the transport owns the probe but
      // is not yet bound to the client. client.close() alone would be a no-op.
      const closing = client?.transport ? client.close() : transport?.close();
      if (closing) await withTimeoutReject(closing, CLOSE_TIMEOUT_MS, 'closing MCP transport timed out');
    } catch (err) {
      safeWarn(`magpie-project-mcp: close warning: ${redactSecretText(errText(err))}`);
    }
  }

  // Serialize normal closes. An expired HTTP session stops accepting new calls,
  // but other requests that the server already accepted may still have replies.
  function closePoolConnection(pool, detachOnlyIfCurrent = null, preserveReplies = false) {
    // A close can precede the pending list rejection. Remember unfinished
    // work before disconnect or idle release clears the per-connection flags.
    if (pool.everConnected && (pool.refreshing || pool.listChanged)) pool.catalogStale = true;
    const task = pool.closeChain.then(async () => {
      const client = pool.client;
      const transport = pool.transport;
      const genAbort = pool.generationAbort;
      if (detachOnlyIfCurrent !== null && client !== detachOnlyIfCurrent) return;
      pool.client = null;
      pool.transport = null;
      pool.generationAbort = null;
      clearTimeout(pool.listTimer);
      pool.listTimer = null;
      pool.nextListAt = 0;
      pool.listDelay = CATALOG_COOLDOWN_MS;
      pool.listChanged = false;
      pool.refreshing = null;
      pool.manualRefresh = null;
      const pending = pool.requests;
      pool.requests = new Set();
      if (preserveReplies && pending.size && !pool.retired) {
        const close = () => {
          if (pool.draining.delete(close)) return closeSpecificClient(client, transport, genAbort);
        };
        pool.draining.add(close);
        Promise.allSettled(pending).then(close);
        return;
      }
      pool.closing = true;
      try {
        await closeSpecificClient(client, transport, genAbort);
      } finally {
        pool.closing = false;
      }
    });
    pool.closeChain = task;
    return task;
  }

  // The SDK walks all pages and populates the output-schema cache. A change
  // during discovery invalidates the snapshot, not the connection. Bound even
  // a server that announces a change in response to every list request.
  async function readToolMap(pool, client, budgetMs) {
    const signal = AbortSignal.any([pool.generationAbort.signal, AbortSignal.timeout(budgetMs)]);
    for (let i = 0; i < MAX_CATALOG_READS; i++) {
      signal.throwIfAborted();
      pool.listChanged = false;
      let page;
      try {
        page = await client.listTools(undefined, {
          signal, timeout: Math.min(30000, budgetMs), cacheMode: 'refresh',
        });
      } catch (err) {
        if (pool.client === client && pool.listChanged && !transportFailure(pool, client, err)) continue;
        throw err;
      }
      signal.throwIfAborted();
      // A detached HTTP client may still be draining accepted business calls.
      // Its late list must not consume a refresh queued for the new client.
      if (pool.client !== client) throw new Error('connection superseded during tool discovery');
      if (!pool.listChanged) return buildToolMap(pool, page.tools);
    }
    throw new Error('MCP tool list changed during every read');
  }

  function buildToolMap(pool, rawTools) {
    const map = new Map();
    const publicNames = new Set();
    const { enabledTools, disabledTools } = pool.resolved;
    const enabled = enabledTools && new Set(enabledTools);
    const disabled = new Set(disabledTools);
    let changed = false;
    for (const tool of rawTools) {
      const rawName = tool.name;
      if (!rawName || disabled.has(rawName) || (enabled && !enabled.has(rawName))) continue;
      const previous = pool.tools.get(rawName);
      const name = previous?.name ?? publicToolName(pool.serverName, rawName);
      if (name === pool.loaderName) continue;
      // Reject the complete candidate before replacing any session’s selection.
      if (publicNames.has(name)) throw new Error(`Duplicate MCP tool name: ${name}`);
      publicNames.add(name);
      const item = {
        name,
        rawName,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        taskRequired: tool.execution?.taskSupport === 'required',
      };
      if (previous && isDeepStrictEqual(previous, item)) map.set(rawName, previous);
      else {
        changed = true;
        map.set(rawName, item);
      }
    }
    return !changed && map.size === pool.tools.size ? pool.tools : map;
  }

  function publishCatalog(pool, tools) {
    pool.catalogStale = false;
    const changed = pool.tools !== tools;
    if (changed) {
      pool.tools = tools;
      pool.displayTools = null;
      pool.prompt = null;
    }
    for (const state of pool.subscribers) {
      if (state.disposed) continue;
      const entry = state.servers.get(pool.serverName);
      if (entry?.pool !== pool || (!changed && !entry.needsSync)) continue;
      syncSessionEntry(state, entry);
      reconcileConflicts(state);
    }
  }

  function clearPoolRetryTimer(pool) {
    clearTimeout(pool.retryTimer);
    pool.retryTimer = null;
    pool.nextRetryAtMs = 0;
  }

  // Discovery can succeed just before a process exits. Both startup errors
  // and short-lived connections consume the same budget until stable or idle.
  // Step zero is the fast first retry reserved for a dropped connection.
  function advanceBackoff(pool, wasConnected) {
    const now = Date.now();
    if (wasConnected && now - pool.connectedAt >= BACKOFF_MS.at(-1)) pool.nextAttempt = 0;
    pool.attempt = Math.max(wasConnected ? 0 : 1, pool.nextAttempt);
    pool.nextAttempt = pool.attempt + 1;
    pool.lastAutoRetryAt = now;
  }

  function schedulePoolRetry(pool, delayMs) {
    if (pool.retired || pool.closing || disposed || pool.subscribers.size === 0) return;
    if (pool.retryTimer || pool.waking || !delayMs) return;
    pool.nextRetryAtMs = Date.now() + delayMs;
    pool.retryTimer = setTimeout(() => {
      clearPoolRetryTimer(pool);
      if (pool.status === 'failed' || pool.status === 'reconnecting') startBackgroundConnect(pool);
    }, delayMs);
    pool.retryTimer.unref?.();
  }

  async function doOpenPool(pool, wake) {
    const sdk = await getSdk();
    await pool.closeChain;
    if (pool.waking === wake && (pool.client || pool.transport)) await closePoolConnection(pool);
    if (pool.waking !== wake || pool.retired || disposed || !pool.subscribers.size) {
      throw new Error(`MCP pool ${pool.serverName} is closed`);
    }

    const generationAbort = new AbortController();
    pool.sdk = sdk;
    pool.generationAbort = generationAbort;
    const config = pool.resolved;
    const client = new sdk.Client({ name: 'dsh-mcp-client', version: '0.0.1' }, {
      capabilities: {},
      jsonSchemaValidator: outputValidators(sdk),
      versionNegotiation: { mode: 'auto' },
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged() {
            if (pool.client !== client || generationAbort.signal.aborted) return;
            pool.listChanged = true;
            schedulePoolToolsRefresh(pool, client, true);
          },
        },
      },
    });
    client.onclose = () => {
      if (!generationAbort.signal.aborted) handlePoolLost(pool, 'connection closed', client);
    };

    let transport;
    if (config.transport === 'streamable-http') {
      transport = new sdk.StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers || {} },
      });
    } else {
      transport = new sdk.StdioClientTransport({
        command: config.command,
        args: Array.isArray(config.args) ? config.args : [],
        env: buildChildEnv(config.env),
        cwd: config.cwd || undefined,
      });
    }
    pool.client = client;
    pool.transport = transport;

    try {
      const startup = config.startupTimeoutMs || STARTUP_TIMEOUT_MS;
      await withTimeoutReject(
        client.connect(transport, { signal: generationAbort.signal, timeout: startup }),
        startup + 5000,
        `${config.transport === 'stdio' ? 'process startup' : 'HTTP connect'} timed out`,
      );
      if (pool.waking !== wake || generationAbort.signal.aborted || pool.client !== client || pool.retired) {
        throw new Error('connection superseded during startup');
      }
      pool.refreshing = readToolMap(pool, client, 35000);
      const nextMap = await pool.refreshing;
      if (pool.waking !== wake || generationAbort.signal.aborted || pool.client !== client || pool.retired) {
        throw new Error('connection superseded during tool discovery');
      }
      pool.refreshing = null;
      const rawInstr = (client.getInstructions?.() || '').trimEnd();

      if (rawInstr !== pool.instructionsRaw) pool.prompt = null;
      pool.instructionsRaw = rawInstr;
      pool.instructionsText = rawInstr ? `### MCP server: ${pool.serverName}\n\n${rawInstr}` : '';
      pool.status = 'connected';
      pool.error = null;
      pool.connectedAt = Date.now();
      if (!pool.everConnected) pool.lastUsedAt = pool.connectedAt;
      pool.everConnected = true;
      pool.sleepingAt = 0;
      pool.attempt = 0;
      clearPoolRetryTimer(pool);

      publishCatalog(pool, nextMap);
      if (pool.listChanged) schedulePoolToolsRefresh(pool, client, true);
      safeInfo(`magpie-project-mcp: shared pool ${pool.serverName} connected (${config.transport}, ${pool.tools.size} tools, ${pool.subscribers.size} session subscriber(s))`);
      return client;
    } catch (err) {
      if (pool.client === client) await closePoolConnection(pool, client);
      throw err;
    }
  }

  function ensurePoolLive(pool) {
    if (pool.retired || disposed) return Promise.reject(new Error(`MCP server ${pool.serverName} connection pool is closed`));
    if (pool.status === 'connected' && pool.client && !pool.client.transport?.closed) return Promise.resolve(pool.client);
    if (pool.waking) return pool.waking.promise;
    clearPoolRetryTimer(pool);
    pool.status = pool.everConnected ? 'reconnecting' : 'connecting';
    pool.error = null;
    // Idle release can cancel background recovery. Never let its rejection
    // mark a sleeping pool failed or clear a newer explicit wake.
    const wake = {};
    pool.waking = wake;
    wake.promise = doOpenPool(pool, wake).catch((err) => {
      if (pool.waking !== wake) return;
      const reason = redactSecretText(errText(err));
      if (!pool.retired && !disposed) {
        pool.status = 'failed';
        pool.error = reason;
        advanceBackoff(pool, false);
      }
      throw new Error(reason);
    }).finally(() => {
      if (pool.waking !== wake) return;
      pool.waking = null;
      if (pool.status === 'failed') schedulePoolRetry(pool, BACKOFF_MS[pool.attempt - 1]);
    });
    return wake.promise;
  }

  function startBackgroundConnect(pool) {
    ensurePoolLive(pool).catch((err) => {
      if (!pool.retired && !disposed) safeWarn(`magpie-project-mcp: ${pool.serverName} connection failed: ${errText(err)}`);
    });
  }

  function handlePoolLost(pool, reason, clientRef, failure) {
    if (pool.retired || disposed || pool.status !== 'connected' || pool.client !== clientRef) return;
    advanceBackoff(pool, true);
    const delay = pool.attempt ? BACKOFF_MS[pool.attempt - 1] : 1000;
    pool.status = delay ? 'reconnecting' : 'failed';
    pool.error = reason;
    closePoolConnection(pool, clientRef, failure === 'session').then(() => {
      if (pool.status === 'reconnecting') schedulePoolRetry(pool, delay);
    }).catch((err) => safeWarn(`magpie-project-mcp: disconnect failed: ${errText(err)}`));
  }

  function transportFailure(pool, client, err) {
    const { ProtocolError, SdkErrorCode, SdkHttpError } = pool.sdk;
    // A JSON-RPC error is a reply, even when its message mentions another connection.
    if (err instanceof ProtocolError) return null;
    if (err instanceof SdkHttpError) {
      const refused = client.transport?.sessionId && (err.status === 404 ||
        (err.status === 400 && /session|not initialized/i.test(err.data?.text)));
      return refused ? 'session' : null;
    }
    if (pool.client !== client || err?.code === SdkErrorCode.ConnectionClosed ||
        err?.code === SdkErrorCode.NotConnected) return 'connection';
    const code = err?.cause?.code ?? err?.code;
    if (code === 'ECONNREFUSED') return pool.meta.transport === 'streamable-http' ? 'session' : 'connection';
    if (['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code) ||
        /^(?:fetch failed|socket hang up|connection (?:closed|lost)|disconnected)$/i.test(errText(err))) {
      // An HTTP request can lose its socket without losing the shared MCP session.
      return pool.meta.transport === 'streamable-http' ? 'request' : 'connection';
    }
    return null;
  }

  function schedulePoolToolsRefresh(pool, client, automatic = false) {
    if (pool.retired || pool.closing || pool.client !== client || pool.status !== 'connected') return;
    if (pool.refreshing) return pool.refreshing;
    // A server can also emit list_changed just after every reply. Keep one
    // trailing refresh per pool. Explicit refreshes bypass the cooldown.
    const delay = pool.nextListAt - Date.now();
    if (automatic && delay > 0) {
      if (!pool.listTimer) {
        pool.listTimer = setTimeout(() => {
          pool.listTimer = null;
          schedulePoolToolsRefresh(pool, client, true);
        }, Math.min(delay, 10000));
        pool.listTimer.unref?.();
      }
      return;
    }
    clearTimeout(pool.listTimer);
    pool.listTimer = null;
    const previous = pool.tools;
    pool.refreshing = (async () => {
      try {
        const tools = await readToolMap(pool, client, 20000);
        if (pool.client !== client || pool.retired || pool.status !== 'connected') return;
        publishCatalog(pool, tools);
        safeInfo(`magpie-project-mcp: refreshed shared pool ${pool.serverName} tool list (${pool.tools.size} tools)`);
      } catch (err) {
        if (pool.client !== client || pool.retired || pool.status !== 'connected') return;
        const failure = transportFailure(pool, client, err);
        if (failure && failure !== 'request') handlePoolLost(pool, 'connection lost during tool discovery', client, failure);
        else pool.catalogStale = true;
        safeWarn(`magpie-project-mcp: tool list refresh failed for ${pool.serverName}: ${redactSecretText(errText(err))}`);
      } finally {
        if (pool.client === client) {
          pool.refreshing = null;
          const repeated = automatic && delay > -CATALOG_COOLDOWN_MS && pool.tools === previous;
          pool.listDelay = repeated ? Math.min(10000, pool.listDelay * 2) : CATALOG_COOLDOWN_MS;
          pool.nextListAt = Date.now() + pool.listDelay;
          // A burst beyond the per-read limit still gets a chance to settle.
          if (pool.listChanged) schedulePoolToolsRefresh(pool, client, true);
        }
      }
    })();
    return pool.refreshing;
  }

  // ---------------------------------------------------------------------------
  // Business tool invocation through the shared pool (dynamic client lookup)
  // ---------------------------------------------------------------------------

  // Cancelling one waiter must not interrupt other sessions sharing the wake.
  async function waitForPool(pool, signal) {
    signal?.throwIfAborted();
    const ready = ensurePoolLive(pool);
    if (!signal || !pool.waking) return ready;
    const cancelled = Promise.withResolvers();
    const cancel = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      return await Promise.race([ready, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  function checkRegistration(entry, item) {
    if (entry.disposed || entry.registrations.get(item.rawName)?.item !== item ||
        entry.pool.tools.get(item.rawName) !== item) {
      throw new Error(`MCP tool ${item.name} changed or is no longer loaded in this session; request not sent. Check the current tool list.`);
    }
  }

  async function poolCall(entry, item, args, exec) {
    const { pool } = entry;
    const { rawName } = item;
    const signal = exec?.signal;
    signal?.throwIfAborted();
    checkRegistration(entry, item);
    pool.inFlight++;
    pool.lastUsedAt = Date.now();
    try {
      let client;
      try {
        client = await waitForPool(pool, signal);
      } finally {
        // The last unsubscribe can itself abort the wake. Honor caller
        // cancellation first, then report revocation before a startup error.
        signal?.throwIfAborted();
        checkRegistration(entry, item);
      }
      if (pool.client !== client || pool.status !== 'connected') {
        throw new Error(`MCP server ${pool.serverName} disconnected before dispatch; request not sent.`);
      }
      const generation = pool.generationAbort.signal;
      const pending = pool.requests;
      const request = client.callTool({
        name: rawName,
        arguments: args && typeof args === 'object' ? args : {},
      }, {
        signal: signal ? AbortSignal.any([signal, generation]) : generation,
        timeout: pool.resolved.toolCallTimeoutMs || DEFAULT_TOOL_CALL_TIMEOUT_MS,
        // Pin the checked schemas. The SDK otherwise may re-list and send a
        // second tools/call after a parameter-header mismatch on modern MCP.
        toolDefinition: { name: rawName, inputSchema: item.inputSchema, outputSchema: item.outputSchema },
      });
      pending.add(request);
      try {
        return await request;
      } catch (err) {
        signal?.throwIfAborted();
        const failure = transportFailure(pool, client, err);
        if (!failure) throw err;
        // A dropped reply does not mean the server did not commit the operation.
        if (failure !== 'request') handlePoolLost(pool, 'connection lost during call', client, failure);
        throw new Error(`MCP ${pool.serverName}/${rawName}: outcome unknown after disconnect; check the result before retrying (${redactSecretText(errText(err))})`);
      } finally {
        pending.delete(request);
      }
    } finally {
      pool.inFlight--;
      pool.lastUsedAt = Date.now();
    }
  }

  // ---------------------------------------------------------------------------
  // Per-session tool registration (each session owns its loader & loaded names)
  // ---------------------------------------------------------------------------

  function makeLoaderTool(state, entry) {
    const { serverName: name, loaderName: loaderPublicName } = entry;
    return defineTool({
      name: loaderPublicName,
      description: `Add tools from MCP server ${name} to your tool list. The system prompt lists them under "On-demand tools from MCP server ${name}".`,
      guidance: {
        section: `mcp:${name}:tools`,
        order: 'MCP_SERVERS',
        text: () => buildCatalogPrompt(entry.pool, name, loaderPublicName),
      },
      parameters: { tools: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Tool names exactly as that list shows them.',
      } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: (args, exec) => handleLoadTools(state, name, entry, args, exec),
    });
  }

  // DSH loaders and business tools share a name table within one agent. Do not
  // probe the host registry (which also contains inherited definitions).
  function recordNameConflict(state, entry, item) {
    const name = item?.name ?? entry.loaderName;
    if (!state.nameOwners.has(name)) return false;
    if (!state.conflicts.has(entry)) state.conflicts.set(entry, new Map());
    // A loader has no raw name. Eager servers may offer a real load_tools.
    state.conflicts.get(entry).set(name, item?.rawName ?? null);
    return true;
  }

  function registerTool(state, entry, toolsSvc, item) {
    const definition = item ? mcpClient.createMcpToolDefinition(ctx, {
      ...item,
      call: (args, exec) => poolCall(entry, item, args, exec),
    }) : makeLoaderTool(state, entry);
    const dispose = toolsSvc.register(definition);
    // The host emits tools/change synchronously, before returning the disposer.
    // The session may have left or switched projects inside that notification.
    if (entry.disposed) {
      dispose();
      return;
    }
    state.nameOwners.set(definition.name, entry);
    if (item) entry.registrations.set(item.rawName, { item, dispose });
    else entry.loaderDispose = dispose;
  }

  function unregisterTool(state, dispose, name) {
    state.nameOwners.delete(name);
    try { dispose(); } catch (err) {
      safeWarn(`magpie-project-mcp: could not unregister ${name}: ${redactSecretText(errText(err))}`);
    }
  }

  function syncSessionEntry(state, entry) {
    if (state.disposed || entry.disposed) return;
    const { pool, loaderName } = entry;
    // Existing disposers do not need a fresh registry lookup. Revoke stale
    // definitions first, even when adding replacements must wait.
    const want = loaderName ? entry.loadedToolNames : pool.tools;
    if (loaderName) {
      for (const rn of want) if (!pool.tools.has(rn)) want.delete(rn);
    }
    for (const [rn, registration] of entry.registrations) {
      if (want.has(rn) && pool.tools.get(rn) === registration.item) continue;
      entry.registrations.delete(rn);
      unregisterTool(state, registration.dispose, registration.item.name);
    }

    entry.needsSync = true;
    const toolsSvc = getToolsSvc(state);
    if (!toolsSvc) return;
    entry.needsSync = false;
    function restore(item) {
      if (entry.disposed || recordNameConflict(state, entry, item)) return;
      try {
        registerTool(state, entry, toolsSvc, item);
      } catch (err) {
        entry.needsSync = true;
        safeWarn(`magpie-project-mcp: could not register ${item?.name ?? loaderName}: ${redactSecretText(errText(err))}`);
      }
    }
    if (loaderName && !entry.loaderDispose) restore();
    for (const rn of want.keys()) {
      if (!entry.registrations.has(rn)) restore(pool.tools.get(rn));
    }
  }

  // Check after replacement, not during unregister: a new schema keeps the
  // original owner. A refused on-demand choice was never added to its wanted set.
  function reconcileConflicts(state) {
    for (const [entry, names] of state.conflicts) {
      let released = false;
      for (const [name, raw] of names) {
        const owner = state.nameOwners.get(name);
        if (owner === entry || (raw !== null && !entry.pool.tools.has(raw))) names.delete(name);
        else if (!owner) {
          names.delete(name);
          released = true;
        }
      }
      if (!names.size) state.conflicts.delete(entry);
      if (released) syncSessionEntry(state, entry);
    }
  }

  async function handleLoadTools(state, name, entry, args, exec) {
    const { pool } = entry;
    const signal = exec?.signal;
    const checkLoader = () => {
      signal?.throwIfAborted();
      if (state.disposed || entry.disposed || state.servers.get(name) !== entry) {
        throw new Error(`MCP server ${name} is no longer configured for this session`);
      }
    };
    checkLoader();
    const requested = new Set(Array.isArray(args?.tools) ? args.tools.map(String) : []);
    if (!requested.size) throw new Error(`${publicToolName(name, 'load_tools')} requires at least one tool name`);

    pool.lastUsedAt = Date.now();
    pool.inFlight++;
    try {
      await waitForPool(pool, signal);
    } catch (err) {
      checkLoader();
      const cleanError = redactSecretText(errText(err));
      throw new Error(`MCP server ${name} is currently unreachable (auto-reconnect failed): ${cleanError}`);
    } finally {
      pool.inFlight--;
    }
    checkLoader();

    const unknown = [...requested].filter((n) => !pool.tools.has(n));
    if (unknown.length > 0) {
      throw new Error(`MCP server ${name} does not offer ${unknown.map((n) => `"${n}"`).join(', ')}; use names from its on-demand tool list`);
    }

    const toolsSvc = getToolsSvc(state);
    if (!toolsSvc) throw new Error('Tool registry service is unavailable in this session');

    const pending = [], present = [];
    for (const rawName of requested) {
      const item = pool.tools.get(rawName);
      if (entry.registrations.has(rawName)) present.push(item.name);
      else pending.push(item);
    }
    // Reject a known conflict before partially applying a multi-tool request.
    const blocked = pending.filter(item => recordNameConflict(state, entry, item));
    if (blocked.length) {
      throw new Error(`MCP tool name conflict: ${blocked.map(item => item.name).join(', ')} already in use by another project server.`);
    }
    const loaded = [];
    for (const item of pending) {
      try {
        registerTool(state, entry, toolsSvc, item);
        loaded.push(item);
        checkLoader();
      } catch (err) {
        // A host rejection rolls back this batch, not an earlier selection.
        // A synchronous exit may already have removed part of the batch.
        for (const added of loaded.reverse()) {
          const registration = entry.registrations.get(added.rawName);
          if (registration?.item !== added) continue;
          entry.registrations.delete(added.rawName);
          unregisterTool(state, registration.dispose, added.name);
        }
        checkLoader();
        throw new Error(`Could not load tool ${item.name}: ${redactSecretText(errText(err))}`);
      }
    }
    for (const item of loaded) entry.loadedToolNames.add(item.rawName);
    pool.lastUsedAt = Date.now();
    return [
      ...(loaded.length > 0 ? [`Loaded: ${loaded.map(item => item.name).join(', ')}.`] : []),
      ...(present.length > 0 ? [`Already loaded: ${present.join(', ')}.`] : []),
    ].join('\n');
  }

  // ---------------------------------------------------------------------------
  // Session config discovery, reconciliation & pool attach/detach
  // ---------------------------------------------------------------------------

  function detachSessionEntry(state, name, entry) {
    if (entry.disposed) return;
    entry.disposed = true;
    state.conflicts.delete(entry);
    if (entry.loaderDispose) {
      unregisterTool(state, entry.loaderDispose, entry.loaderName);
      entry.loaderDispose = null;
    }
    for (const { item, dispose } of entry.registrations.values()) unregisterTool(state, dispose, item.name);
    entry.registrations.clear();
    entry.loadedToolNames.clear();

    const pool = entry.pool;
    if (pool) {
      pool.subscribers.delete(state);
      if (pool.subscribers.size === 0) retirePool(pool);
    }
    state.servers.delete(name);
  }

  function retirePool(pool) {
    pool.retired = true;
    clearPoolRetryTimer(pool);
    for (const close of pool.draining) close();
    if (pools.get(pool.key) === pool) pools.delete(pool.key);
    pool.subscribers.clear();
    closePoolConnection(pool)
      .then(() => safeInfo(`magpie-project-mcp: released unused shared pool ${pool.serverName} (0 subscribers)`))
      .catch((err) => safeWarn(`magpie-project-mcp: retire pool error: ${errText(err)}`));
  }

  // Coalesce one pending round behind the current one. Callers wait for the
  // round they joined, not for a busy watcher queue to become completely empty.
  function requestScan(batch) {
    if (disposed) return;
    for (const state of batch) if (!state.disposed) pendingAgents.add(state);
    if (!scanQueued && pendingAgents.size) {
      scanQueued = true;
      scanTask = scanTask.then(async () => {
        scanQueued = false;
        if (disposed) return;
        const next = [...pendingAgents];
        pendingAgents.clear();
        try {
          await reconcileBatch(next, scanTask);
        } catch (err) {
          for (const state of next) if (!state.disposed) state.configError = true;
          safeWarn(`magpie-project-mcp: scan failed (${err.code || err.name})`);
        }
      });
    }
    return scanTask;
  }

  function stopWatching(dir, record) {
    if (watchers.get(dir) !== record) return;
    watchers.delete(dir);
    clearTimeout(record.timer);
    for (const state of record.sessions) state.watchedDirs.delete(dir);
    record.sessions.clear();
    record.watcher.close();
  }

  function releaseWatchers(state, wanted = new Map()) {
    for (const dir of state.watchedDirs) {
      if (wanted.get(dir) === watchers.get(dir)?.identity) continue;
      state.watchedDirs.delete(dir);
      const record = watchers.get(dir);
      record.sessions.delete(state);
      if (!record.sessions.size) stopWatching(dir, record);
    }
  }

  // A native watcher can miss its first events. Compare only paths sampled
  // during discovery, once, unless a real event already scheduled a scan.
  function watchVersion(info) {
    if (!info) return info;
    return directoryIdentity(info) ?? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  }

  function scheduleWatch(dir, record) {
    clearTimeout(record.timer);
    const timer = record.timer = setTimeout(async () => {
      const initial = record.initial;
      record.initial = null;
      if (initial) {
        try {
          const changed = await Promise.all(Array.from(initial, async ([file, before]) =>
            before !== watchVersion(await checkPath(file))));
          if (!changed.some(Boolean)) return;
        } catch (err) {
          safeWarn(`magpie-project-mcp: cannot verify new watch (${err.code || err.name})`);
          return;
        }
      }
      if (watchers.get(dir) === record && record.timer === timer) requestScan(record.sessions);
    }, options.watchDebounceMs);
    timer.unref?.();
  }

  function armNewWatches(checks, batch) {
    let scanned;
    for (const [file, { info }] of checks) {
      const dir = path.dirname(file);
      const record = watchers.get(dir);
      if (!record?.initial || !watchNames.has(path.basename(file).toLowerCase())) continue;
      const version = watchVersion(info);
      if (record.initial.has(file) && record.initial.get(file) !== version) {
        // A late subscriber can see a write missed by the others. Turn the
        // pending check into a shared scan, even if the file changes back.
        scanned ??= new Set(batch);
        if ([...record.sessions].some(state => !scanned.has(state))) {
          record.initial = null;
          continue;
        }
      }
      record.initial.set(file, version);
      if (!record.timer) scheduleWatch(dir, record);
    }
  }

  function watchDirectory(state, dir, identity) {
    let record = watchers.get(dir);
    if (record && record.identity !== identity) {
      // An atomic directory replacement leaves fs.watch bound to the old inode.
      requestScan(record.sessions);
      stopWatching(dir, record);
      record = null;
    }
    if (state.watchedDirs.has(dir)) return;
    if (!record) {
      record = { identity, initial: new Map(), sessions: new Set(), watcher: null, timer: null };
      try {
        record.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
          if (watchers.get(dir) !== record || disposed) return;
          if (filename && !watchNames.has(String(filename).toLowerCase())) return;
          record.initial = null;
          scheduleWatch(dir, record);
        });
        record.watcher.on('error', (err) => {
          safeWarn(`magpie-project-mcp: watch error on ${dir}: ${errText(err)}`);
          stopWatching(dir, record);
        });
        watchers.set(dir, record);
      } catch (err) {
        safeWarn(`magpie-project-mcp: cannot watch ${dir}: ${errText(err)}`);
        return;
      }
    }
    record.sessions.add(state);
    state.watchedDirs.add(dir);
  }

  function currentDirectory(session) {
    const working = ctx.get('workingDirectory');
    if (working?.host?.(session)) return '';
    return (working?.get ? working.get(session) : session?.header?.cwd) ?? '';
  }

  function updateDirectory(state, ready, dir = currentDirectory(state.agent.session)) {
    if (dir === state.visit.dir) return state.visit;
    // Several visits can share one queued scan. Publish the new identity
    // before unregistering tools, whose notifications can change it again.
    const visit = state.visit = { dir, ready };
    // Never leave project A's tools callable while discovering B or a remote host.
    releaseWatchers(state);
    for (const [name, entry] of state.servers) detachSessionEntry(state, name, entry);
    state.invalid = new Map();
    state.sources = new Map();
    state.configError = false;
    return visit;
  }

  async function readSource(file) {
    try {
      const text = await fs.promises.readFile(file, 'utf8');
      return parseConfigText(text, file);
    } catch (err) {
      // Parser messages can contain source lines with credentials.
      const where = Number.isInteger(err.line) ? ` at ${err.line}:${err.column}` : '';
      safeWarn(`magpie-project-mcp: cannot parse or read ${file}${where}`);
      return null;
    }
  }

  function sharedRead(file, reads) {
    if (!reads.has(file)) reads.set(file, readSource(file));
    return reads.get(file);
  }

  async function discover(startDir, reads = new Map(), onDirectory, checks) {
    const { files, dirs, roots } = await findConfigFiles(startDir, options.files, options.searchParents, onDirectory, checks);
    const sources = new Map();
    const entries = await Promise.all(files.map(({ path, unreadable }) => {
      if (unreadable) {
        safeWarn(`magpie-project-mcp: cannot access configuration ${path}`);
        return null;
      }
      return sharedRead(path, reads);
    }));
    files.forEach((file, i) => sources.set(file.rel, { ...file, entries: entries[i] }));
    return { dirs, roots, sources, configError: entries.includes(null) };
  }

  // Retaining a source and verifying a new watch both distinguish access
  // failures from absence. Only the former shares the discovery samples.
  async function checkPath(file, checks) {
    try {
      return await statIfPresent(file, checks);
    } catch (err) {
      if (!err.code) throw err;
      return undefined;
    }
  }

  // The nearer source is still unresolved. A parseable parent can revoke an
  // old entry, but must not introduce a new command or unmask a changed one.
  function confirmedParent(prior, entries) {
    if (!entries) return prior;
    const current = new Map(entries.map(({ rawKey, entry }) => [rawKey, entry]));
    const retained = [];
    for (const item of prior.entries) {
      if (!current.has(item.rawKey)) continue;
      retained.push(isDeepStrictEqual(current.get(item.rawKey), item.entry)
        ? item : { rawKey: item.rawKey, entry: { disabled: true } });
      current.delete(item.rawKey);
    }
    // A new disable can revoke a lower-priority service even if the parent
    // never offered it. Never start new commands from a shadowed parent.
    for (const [rawKey, entry] of current) {
      if (isDisabled(entry)) retained.push({ rawKey, entry });
    }
    return { ...prior, entries: retained };
  }

  // A broken child can hide a healthy parent from normal discovery. While it
  // remains in use, keep watching that source and any intervening Git boundary.
  async function retainSources(result, previous, checks, reads) {
    const sources = new Map(result.sources);
    const dirs = new Map(result.dirs);
    for (const [rel, item] of sources) {
      let prior = previous.get(rel);
      if (item.entries || !prior?.entries) continue;
      if (prior.path !== item.path) {
        const paths = result.roots.map(root => path.resolve(root, rel));
        const parent = paths.indexOf(prior.path);
        if (parent <= paths.indexOf(item.path)) continue;
        const file = await checkPath(prior.path, checks);
        if (file === null || (file && !file.isFile())) continue;
        if (file) prior = confirmedParent(prior, await sharedRead(prior.path, reads));
        const parents = result.roots.slice(0, parent + 1);
        parents.push(...projectIntermediates(result.roots[parent], rel), path.dirname(prior.path));
        for (const dir of parents) {
          if (dirs.has(dir)) continue;
          const info = await checkPath(dir, checks);
          const identity = info === undefined ? watchers.get(dir)?.identity : directoryIdentity(info);
          if (identity) dirs.set(dir, identity);
        }
      }
      sources.set(rel, prior);
    }
    return { sources, dirs };
  }

  async function reconcileBatch(batch, round) {
    const byCwd = new Map(), reads = new Map(), bySources = new Map(), checks = new Map();
    for (const state of batch) {
      if (disposed || state.disposed) continue;
      try {
        const visit = updateDirectory(state, round);
        if (state.disposed || state.visit !== visit) continue;
        if (!byCwd.has(visit.dir)) byCwd.set(visit.dir, new Map());
        byCwd.get(visit.dir).set(state, visit);
      } catch (err) {
        state.configError = true;
        safeWarn(`magpie-project-mcp: cannot resolve project directory (${err.code || err.name})`);
      }
    }
    await Promise.all([...byCwd].map(async ([startDir, visits]) => {
      const current = state => !disposed && !state.disposed && visits.get(state) === state.visit;
      const sessions = [...visits.keys()];
      let result;
      try {
        // Subscribe before checking children. A creation in the gap before watch()
        // otherwise has neither a file in the snapshot nor a guaranteed event.
        result = await discover(startDir, reads, (dir, identity) => {
          for (const state of sessions) if (current(state)) watchDirectory(state, dir, identity);
        }, checks);
      } catch (err) {
        for (const state of sessions) if (current(state)) state.configError = true;
        safeWarn(`magpie-project-mcp: cannot scan project configuration (${err.code || err.name})`);
        return;
      }
      const retained = result.configError
        ? await Promise.all(sessions.map(s => retainSources(result, s.sources, checks, reads))) : null;
      for (const [i, state] of sessions.entries()) {
        if (!current(state)) continue;
        const dirs = retained ? retained[i].dirs : result.dirs;
        if (retained) {
          for (const [dir, identity] of dirs) {
            if (!result.dirs.has(dir)) watchDirectory(state, dir, identity);
          }
        }
        releaseWatchers(state, dirs);
        state.configError = result.configError;
        try {
          if (retained) {
            state.sources = retained[i].sources;
            reconcileOnce(state, readDesiredServers(state.sources));
          } else {
            state.sources = result.sources;
            // One file can be a custom path in one project and an Agents or
            // Codex source in another. Only the file bytes are always shared.
            const key = JSON.stringify([...result.sources.values()].map(({ path, dir }) => [path, dir]));
            if (!bySources.has(key)) bySources.set(key, readDesiredServers(result.sources));
            reconcileOnce(state, bySources.get(key));
          }
        } catch (err) {
          state.configError = true;
          safeWarn(`magpie-project-mcp: cannot reconcile project configuration (${err.code || err.name})`);
        }
      }
    }));
    armNewWatches(checks, batch);
  }

  function readDesiredServers(sources) {
    const desired = new Map();
    const invalid = new Map();
    const takenRawByName = new Map();
    const seen = new Set();
    for (const item of sources.values()) {
      for (const { rawKey, entry } of item.entries || []) {
        if (seen.has(rawKey)) continue;
        seen.add(rawKey); // A disabled higher-priority entry also masks lower copies.
        if (isDisabled(entry)) continue;
        const serverName = normalizeServerName(rawKey, takenRawByName);
        const meta = { rawKey, sourceFile: item.path, target: summarizeTarget(entry) };
        try {
          if (entry?.bearer_token_env_var || entry?.env_http_headers || entry?.env_vars) {
            invalid.set(serverName, {
              meta, errorCode: 'hostEnvironment',
              error: 'Project MCP cannot import credentials or variables from the host environment.',
            });
            continue;
          }
          const magpieHub = isMagpieHub(entry);
          const candidate = buildServerInput(rawKey, entry, item.dir, options, serverName);
          if (!candidate) {
            invalid.set(serverName, { meta, errorCode: 'missingTarget', error: 'Expected a command or an HTTP URL.' });
            continue;
          }
          if (candidate.transport === 'streamable-http' && !['http:', 'https:'].includes(new URL(candidate.url).protocol)) {
            throw new Error('Invalid HTTP URL');
          }
          if (magpieHub) meta.magpieHub = true;
          // Different configured names can normalize to the same public name.
          // Neither subscriptions nor preview lookups can use the latter alone.
          const key = stableStringify([item.path, rawKey, candidate]);
          desired.set(serverName, { resolved: candidate, key, meta });
        } catch {
          // Invalid field values and URL parser errors can contain credentials.
          invalid.set(serverName, { meta, errorCode: 'invalidConfig', error: 'Invalid project MCP server configuration.' });
        }
      }
    }
    return { desired, invalid };
  }

  function reconcileOnce(state, { desired, invalid }) {
    const visit = state.visit;
    // Read-only after parsing; disposing one subscriber must not mutate the shared map.
    state.invalid = invalid;

    // Detach removed or changed servers from their (possibly shared) pools.
    for (const [name, entry] of [...state.servers]) {
      const d = desired.get(name);
      if (!d || d.key !== entry.pool.key) {
        detachSessionEntry(state, name, entry);
      }
    }

    // Attach new servers to the project's shared pool (creating the pool if needed).
    for (const [name, d] of desired) {
      if (state.disposed || state.visit !== visit) return;
      let entry = state.servers.get(name);
      if (!entry) {
        let pool = pools.get(d.key);
        const newPool = !pool || pool.retired;
        if (newPool) {
          pool = createPool(d.key, name, d.resolved, d.meta);
          pools.set(d.key, pool);
        }
        pool.subscribers.add(state);
        entry = {
          serverName: name,
          pool,
          meta: { ...d.meta, transport: d.resolved.transport, toolLoading: d.resolved.toolLoading },
          loadedToolNames: new Set(),
          loaderName: pool.loaderName,
          loaderDispose: null,
          registrations: new Map(),
          disposed: false,
        };
        state.servers.set(name, entry);
        // Register loader immediately so the entry point is present even before first connect finishes.
        syncSessionEntry(state, entry);
        if (entry.disposed) return;
        if (newPool) startBackgroundConnect(pool);
        safeInfo(`magpie-project-mcp: session ${state.id} subscribed to shared pool ${name} (now ${pool.subscribers.size} subscriber(s))`);
      } else if (entry.needsSync) {
        // Catalogue changes sync subscribers directly. Only retry incomplete registrations.
        syncSessionEntry(state, entry);
      }
    }
    reconcileConflicts(state);
  }

  // ---------------------------------------------------------------------------
  // Pool-level idle release and failed recovery (scoped to whole shared pool)
  // ---------------------------------------------------------------------------

  async function sweepIdlePools() {
    if (options.idleReleaseMs <= 0 || disposed) return;
    for (const pool of [...pools.values()]) {
      if (pool.retired || pool.closing || pool.meta.toolLoading === 'eager') continue;
      // Only explicit waiters and calls keep a previously live service awake.
      if (!pool.everConnected || pool.status === 'sleeping') continue;
      if ((pool.inFlight || 0) > 0) continue;
      if (Date.now() - pool.lastUsedAt < options.idleReleaseMs) continue;
      // Claim sleeping transition synchronously; closePoolConnection serializes on closeChain.
      pool.status = 'sleeping';
      pool.waking = null;
      pool.sleepingAt = Date.now();
      clearPoolRetryTimer(pool);
      pool.attempt = 0;
      pool.nextAttempt = 0;
      pool.error = null;
      await closePoolConnection(pool);
      if (!pool.retired && pool.client === null && pool.status === 'sleeping') {
        safeInfo(`magpie-project-mcp: idle-slept shared pool ${pool.serverName} (${pool.subscribers.size} subscriber(s)) after ${Math.round(options.idleReleaseMs / 60000)}m idle`);
      }
    }
  }

  /** Probe an HTTP MCP endpoint without credentials: any HTTP response means the port is alive. */
  async function probeHttpReachable(target) {
    if (typeof target !== 'string' || !/^https?:\/\//i.test(target)) return false;
    try {
      const res = await fetch(target, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500) });
      try { await res.body?.cancel(); } catch {}
      return true;
    } catch {
      return false;
    }
  }

  async function refreshPools(scope) {
    const now = Date.now();
    const lists = new Map();
    for (const pool of scope) {
      if (pool.retired || pool.waking || !pool.subscribers.size) continue;
      if (pool.status === 'connected') {
        // Concurrent panel requests share one read. If that read is already
        // in the background, a new click needs a fresh snapshot after it.
        if (pool.refreshing && pool.manualRefresh !== pool.refreshing) pool.listChanged = true;
        pool.manualRefresh = schedulePoolToolsRefresh(pool, pool.client);
        lists.set(pool, pool.manualRefresh);
      } else if ((pool.status === 'failed' || pool.status === 'reconnecting') && now - pool.lastManualRetryAt >= 2000) {
        pool.lastManualRetryAt = now;
        startBackgroundConnect(pool);
      }
    }
    // Slow lists can finish in the background. Never wake an idle pool or call a business tool.
    if (!lists.size) return;
    try {
      await withTimeout(Promise.all(lists.values()), 2000, null);
    } finally {
      for (const [pool, reading] of lists) {
        if (pool.manualRefresh === reading) pool.manualRefresh = null;
      }
    }
  }

  // Only exhausted pools use the slow recovery path. Never race a pending retry.
  async function recoverFailedPools() {
    for (const pool of pools.values()) {
      if (disposed || pool.retired || pool.waking || pool.retryTimer || pool.status !== 'failed') continue;
      const now = Date.now();
      if (now - pool.lastAutoRetryAt < Math.max(30000, options.failedRetryMs)) continue;
      pool.lastAutoRetryAt = now;
      if (pool.meta.transport === 'streamable-http' && !(await probeHttpReachable(new URL(pool.resolved.url).origin))) continue;
      if (pool.status === 'failed' && !pool.retired && !pool.waking && !pool.retryTimer && pool.lastAutoRetryAt === now) {
        startBackgroundConnect(pool);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Visual status panel snapshot & HTTP API
  // ---------------------------------------------------------------------------

  // Immutable display rows are sorted once per published pool catalog. The
  // registration overlay, unlike the catalog, belongs to just this session.
  function snapshotTools(entry, catalogs) {
    const pool = entry?.pool;
    if (!pool?.tools.size) return { tools: [] };
    const rows = pool.displayTools ??= Array.from(pool.tools.values(), item => ({
      rawName: item.rawName, fullName: item.name, description: item.description.trim(), loaded: false,
    })).sort((a, b) => a.rawName.localeCompare(b.rawName));
    const { registrations } = entry;
    if (catalogs && pool.subscribers.size > 1) {
      if (!catalogs.has(pool)) catalogs.set(pool, catalogs.size);
      return { catalogIndex: catalogs.get(pool), loadedNames: [...registrations.keys()] };
    }
    if (!registrations.size) return { tools: rows };
    const loaded = [], rest = [];
    for (const row of rows) {
      if (registrations.has(row.rawName)) loaded.push({ ...row, loaded: true });
      else rest.push(row);
    }
    return { tools: loaded.concat(rest) };
  }

  function buildSnapshot(state, summaryOnly, attached) {
    const isPreview = !state.agent;
    const summary = {
      totalServers: state.servers.size + state.invalid.size,
      connectedServers: 0,
      sleepingServers: 0,
      reconnectingServers: 0,
      failedServers: state.invalid.size,
      totalTools: 0,
      loadedTools: 0,
      sleepingLoadedTools: 0,
    };
    for (const { pool, registrations } of state.servers.values()) {
      if (!pool) continue;
      // The catalogue belongs to the pool, but only this session owns its registrations.
      summary.totalTools += pool.tools.size;
      summary.loadedTools += registrations.size;
      if (pool.catalogStale) summary.staleCatalogs = (summary.staleCatalogs || 0) + 1;
      if (pool.status === 'connected') {
        summary.connectedServers++;
        if (!isPreview) attached.connected.add(pool);
      } else if (pool.status === 'sleeping') {
        summary.sleepingServers++;
        summary.sleepingLoadedTools += registrations.size;
        if (!isPreview) attached.sleeping.add(pool);
      } else if (pool.status === 'reconnecting') {
        summary.reconnectingServers++;
      } else if (pool.status === 'failed' || pool.status === 'error') {
        summary.failedServers++;
      }
    }
    if (state.conflicts?.size) {
      summary.nameConflicts = 0;
      for (const names of state.conflicts.values()) summary.nameConflicts += names.size;
    }
    const base = { sessionId: state.id, preview: isPreview || undefined, summary, configError: state.configError || undefined };
    // Never enumerate tools for a collapsed header.
    if (summaryOnly) return base;

    const servers = [];
    const names = new Set([...state.servers.keys(), ...state.invalid.keys()]);
    for (const name of names) {
      const entry = state.servers.get(name) || null;
      const conflicts = state.conflicts?.get(entry);
      const invalid = entry ? null : state.invalid.get(name);
      const pool = entry?.pool || null;
      const meta = entry?.meta || invalid?.meta || { rawKey: name, sourceFile: '', target: '' };

      const status = invalid ? 'failed' : (pool?.status || (isPreview ? 'inactive' : 'connecting'));
      const serverError = invalid ? invalid.error : (pool && pool.status === 'failed' ? (pool.error || null) : null);
      servers.push({
        serverName: name,
        rawKey: meta.rawKey || name,
        magpieHub: meta.magpieHub,
        target: meta.target || '',
        sourceFile: meta.sourceFile || '',
        transport: meta.transport || (String(meta.target || '').startsWith('http') ? 'streamable-http' : 'stdio'),
        status: status || 'connecting',
        error: serverError,
        errorCode: invalid?.errorCode,
        catalogStale: pool?.catalogStale || undefined,
        nameConflicts: conflicts ? [...conflicts.keys()].sort() : undefined,
        attempt: pool?.attempt || 0,
        maxAttempts: pool?.retryTimer ? BACKOFF_MS.length : 0,
        nextRetryAtMs: pool?.nextRetryAtMs || 0,
        connectedAt: pool?.connectedAt || 0,
        sleepingSince: status === 'sleeping' ? (pool?.sleepingAt || 0) : 0,
        lastUsedAt: pool?.lastUsedAt || 0,
        idleReleaseMs: options.idleReleaseMs,
        sharedSubscribers: pool ? pool.subscribers.size : 0,
        inFlight: pool?.inFlight || 0,
        instructions: (pool?.instructionsRaw || '').trim().slice(0, 4000),
        loadingMode: meta.toolLoading || 'on-demand',
        toolCount: pool?.tools.size ?? 0,
        loadedToolCount: entry?.registrations.size ?? 0,
        ...snapshotTools(entry, attached.catalogs),
      });
    }

    servers.sort((a, b) => a.serverName.localeCompare(b.serverName));
    return {
      ...base,
      cwd: state.visit.dir,
      sourceFiles: [...new Set(servers.map((s) => s.sourceFile).filter(Boolean))],
      servers,
    };
  }

  // ---------------------------------------------------------------------------
  // Read-only preview for sessions whose host Agent has not resumed yet
  // ---------------------------------------------------------------------------

  const sessionCwdCache = new Map();
  const pendingPreviews = new Set();

  function invalidatePreview(sid) {
    sessionCwdCache.delete(sid);
    for (const request of pendingPreviews) {
      if (request.sid === sid) request.preview.abort();
    }
  }

  async function readColdDirectory(sid, signal) {
    const query = ctx.get('sessionQuery');
    const projections = ctx.get('sessionProjections');
    if (query?.observeSession && projections?.getProjections) {
      const view = await query.observeSession(sid, { projectionMode: 'none', signal });
      try {
        // A late lease is still ours to dispose, but not to project.
        signal.throwIfAborted();
        const snapshot = projections.getProjections(view.data, ['workingDirectory', 'workingDirectoryHost']);
        if (snapshot.error) throw snapshot.error;
        const { workingDirectory, workingDirectoryHost } = snapshot.values;
        if (workingDirectoryHost) return '';
        return (workingDirectory === undefined ? view.header.cwd : workingDirectory) ?? '';
      } finally {
        view[Symbol.dispose]();
      }
    }
    return (await ctx.get('sessionPersistence')?.stat?.(sid, { signal }))?.header?.cwd ?? '';
  }

  async function resolveCwdForSession(sid, signal) {
    const session = ctx.get('sessions')?.get?.(sid);
    if (session) return currentDirectory(session);
    const cached = sessionCwdCache.get(sid);
    if (cached && Date.now() - cached.at < 60000) return cached.cwd;
    const cwd = await withTimeoutReject(readColdDirectory(sid, signal), 4000, 'session lookup timed out');
    signal.throwIfAborted();
    sessionCwdCache.set(sid, { cwd, at: Date.now() });
    return cwd;
  }

  /** A cold preview never opens a connection or attaches tools. */
  async function buildPreviewState(sid, cwd) {
    const { sources, configError } = await discover(cwd);
    const parsed = readDesiredServers(sources);
    if (configError && !parsed.desired.size && !parsed.invalid.size) throw new ProjectConfigError();
    const serversMap = new Map();
    const { invalid, desired } = parsed;
    for (const [name, d] of desired) {
      serversMap.set(name, {
        serverName: name,
        pool: pools.get(d.key) || null,
        meta: { ...d.meta, transport: d.resolved.transport, toolLoading: d.resolved.toolLoading },
        registrations: new Map(),
      });
    }
    return { id: sid, visit: { dir: cwd }, agent: null, servers: serversMap, invalid, configError };
  }

  // Await the first scan of each visit, not unrelated queued rescans.
  async function waitForWorkspaces(selected) {
    let ready;
    do {
      ready = selected.map(state => state.visit.ready);
      await Promise.all(new Set(ready));
    } while (selected.some((state, i) => !state.disposed && state.visit.ready !== ready[i]));
  }

  async function lookupSession(request, refresh) {
    const { sid } = request;
    if (!states.has(sid)) {
      const agent = ctx.get('agents')?.get?.(sid);
      // Capture the visit before waiting for its initial scan, even if the
      // agent is already visible in the registry but not yet announced.
      if (agent?.ctx) ensureAgent(agent);
    }
    while (!disposed && !request.closed) {
      const state = states.get(sid);
      if (state) {
        if (refresh) {
          const dir = currentDirectory(state.agent.session);
          const scan = requestScan([...states.values()].filter(s => s === state || (dir && s.visit.dir === dir)));
          // Honor a move before the click, even if the host missed the event.
          const target = updateDirectory(state, scan, dir);
          await scan;
          if (!request.closed && !state.disposed && state.visit === target) {
            await refreshPools(Array.from(state.servers.values(), entry => entry.pool));
          }
        }
        await waitForWorkspaces([state]);
        if (!state.disposed) return state;
      } else {
        // A new workspace, agent or explicit refresh supersedes both the
        // directory observation and any file read based on that observation.
        request.preview = new AbortController();
        pendingPreviews.add(request);
        const { signal } = request.preview;
        try {
          const cwd = await resolveCwdForSession(sid, signal);
          signal.throwIfAborted();
          const preview = await buildPreviewState(sid, cwd);
          if (!signal.aborted) return preview;
        } catch (err) {
          if (!signal.aborted) throw err;
        }
      }
      // A preview can become live, or an agent can exit during tools/list.
      // Follow the current session for the reply, never for another refresh.
      refresh = false;
    }
    throw new Error('session lookup cancelled');
  }

  async function selectSessions(params, res) {
    const sid = params.get('sessionId');
    const refresh = params.get('retryFailed') === '1';
    if (!sid) {
      if (refresh) await requestScan(states.values());
      else await scanTask;
      const selected = [...states.values()].filter(s => !s.disposed);
      await waitForWorkspaces(selected);
      if (refresh) {
        await refreshPools(pools.values());
        await waitForWorkspaces(selected);
      }
      return selected;
    }
    const request = { sid, closed: false };
    const cancel = () => {
      request.closed = true;
      request.preview?.abort();
    };
    res.once?.('close', cancel);
    try {
      const previewOnly = params.get('refreshPreview') === '1';
      if (refresh || previewOnly) invalidatePreview(sid);
      return [await withTimeoutReject(lookupSession(request, refresh && !previewOnly), 12000, 'session lookup timed out')];
    } catch (err) {
      cancel();
      throw err;
    } finally {
      res.off?.('close', cancel);
      pendingPreviews.delete(request);
    }
  }

  function registerStatusRoute(inner) {
    const webServer = inner.webServer;
    if (!webServer || typeof webServer.register !== 'function') return;
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: STATUS_API_PATH,
      auth: 'anonymous',
      async handler(req, res) {
        const remote = req.socket?.remoteAddress || '';
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (!loopback) { res.writeHead(403).end(); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        if (req.method === 'HEAD') { res.end(); return; }
        try {
          const params = new URL(req.url || '/', 'http://127.0.0.1').searchParams;
          const selected = await selectSessions(params, res);
          const summaryOnly = params.get('summary') === '1';
          // Deduplicate by pool identity within this request, without exposing pool keys.
          const compact = !params.get('sessionId') && !summaryOnly && params.get('compact') === '1';
          const attached = { connected: new Set(), sleeping: new Set(), catalogs: compact ? new Map() : null };
          const sessions = selected.filter(s => !s.disposed).map((s) => buildSnapshot(s, summaryOnly, attached));
          const connections = { connected: attached.connected.size, sleeping: attached.sleeping.size };
          const catalogs = attached.catalogs?.size
            ? Array.from(attached.catalogs.keys(), pool => pool.displayTools) : undefined;
          res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), pools: pools.size, connections, sessions, catalogs }));
        } catch (err) {
          const code = err instanceof ProjectConfigError ? 'configError' : undefined;
          res.end(JSON.stringify({ ok: false, code, error: redactSecretText(errText(err)), sessions: [] }));
        }
      },
    }), 'magpie-project-mcp:status-route');
  }

  function ensureAgent(agent) {
    if (disposed || !agent || !agent.ctx) return;
    const id = String(agent.id);
    if (states.has(id)) return states.get(id).visit.ready;
    invalidatePreview(id);
    const state = {
      id,
      agent,
      visit: { dir: '', ready: null },
      sources: new Map(),
      servers: new Map(),
      invalid: new Map(),
      nameOwners: new Map(),
      conflicts: new Map(),
      watchedDirs: new Set(),
      disposed: false,
    };
    states.set(id, state);

    state.releaseSession = agent.ctx.effect(() => () => cleanupAgent(state), 'magpie-project-mcp:session');
    state.visit.ready = requestScan([state]);
    return state.visit.ready;
  }

  function cleanupAgent(state) {
    if (state.disposed) return;
    state.disposed = true;
    invalidatePreview(state.id);
    state.releaseSession();
    pendingAgents.delete(state);
    releaseWatchers(state);
    for (const [name, entry] of [...state.servers]) detachSessionEntry(state, name, entry);
    state.servers.clear();
    state.invalid = new Map();
    states.delete(state.id);
  }

  function disposeAll() {
    if (disposed) return;
    disposed = true;
    clearInterval(rescanTimer);
    pendingAgents.clear();
    for (const state of [...states.values()]) cleanupAgent(state);
    states.clear();
    for (const pool of [...pools.values()]) {
      pool.retired = true;
      clearPoolRetryTimer(pool);
      closePoolConnection(pool).catch(() => {});
    }
    pools.clear();
    for (const request of pendingPreviews) request.preview.abort();
    pendingPreviews.clear();
    sessionCwdCache.clear();
  }

  const rescanTimer = setInterval(() => {
    if (disposed) return;
    const now = Date.now();
    for (const [k, v] of sessionCwdCache) if (now - v.at > 120000) sessionCwdCache.delete(k);
    requestScan(states.values());
    sweepIdlePools().catch((err) => safeWarn(`magpie-project-mcp: idle sweep error: ${errText(err)}`));
    recoverFailedPools().catch((err) => safeWarn(`magpie-project-mcp: recovery failed: ${errText(err)}`));
  }, options.rescanIntervalMs);
  rescanTimer.unref?.();

  ctx.effect(() => () => { disposeAll(); }, 'magpie-project-mcp:lifecycle');

  ctx.inject(['webServer'], (inner) => registerStatusRoute(inner));

  ctx.inject(['agents'], (inner) => {
    ctx.on('agent/created', ({ agent }) => ensureAgent(agent));
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'workspace-root/change') return;
      invalidatePreview(session.id);
      const state = states.get(session.id);
      if (!state || state.disposed) return;
      updateDirectory(state, requestScan([state]));
    });
    ctx.on('agent/disposed', ({ agent }) => {
      const state = states.get(String(agent.id));
      if (state) cleanupAgent(state);
    });
    for (const agent of inner.agents.list()) ensureAgent(agent);
    safeInfo(`magpie-project-mcp: attached to ${states.size} live agent(s) with shared project pools; watching ${options.files.join(', ')}; idleReleaseMs=${options.idleReleaseMs}`);
  });
}
