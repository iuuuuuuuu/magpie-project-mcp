window.__ModuleLoader__.load({
  id: 'magpie-project-mcp',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'magpie-project-mcp-ui';
    const API = '/magpie-project-mcp/api/status';

    const zh = {
      'section.title': 'MCP 服务',
      'button.details': '查看完整详情',
      'modal.title': 'MCP 服务状态与工具',
      'scope.current': '当前会话',
      'scope.all': '全部会话',
      'refresh': '刷新',
      'refreshing': '刷新中…',
      'preview': '会话未启动。以下仅预览项目配置和共享连接，服务尚未挂载到此会话。',
      'close': '关闭',
      'summary.projectConnected': '项目已连接',
      'summary.loaded': '项目已加载工具',
      'search.placeholder': '搜索服务、工具来源、工具名或描述…',
      'filter.all': '全部',
      'filter.connected': '已连接',
      'filter.abnormal': '异常/重连中',
      'empty.session': '当前会话未挂载项目 MCP 服务。',
      'empty.filter': '没有匹配的服务或工具。',
      'configError': '项目 MCP 配置有误，列表可能保留上次成功加载的服务。请修正配置后刷新。',
      'serverError.hostEnvironment': '项目 MCP 不能从宿主环境读取凭据或变量。',
      'serverError.missingTarget': '请指定启动命令或 HTTP 地址。',
      'serverError.invalidConfig': '此项目 MCP 服务的配置无效。',
      'loading': '正在读取 MCP 状态…',
      'loadTimeout': '读取 MCP 状态超时，请刷新重试。',
      'loadUnavailable': '暂时无法读取 MCP 状态，请稍后重试。',
      'loadNetwork': '无法连接到 MCP 状态服务，请检查连接。',
      'stale': '当前显示上次读取的结果。',
      'staleCounts': '项目计数来自上次读取的摘要。',
      'summary.staleCatalogs': '工具目录刷新失败',
      'catalogStale': '工具目录刷新失败，当前显示上次读取的目录。',
      'summary.nameConflicts': '工具名冲突',
      'hint.nameConflicts': '以下名称已被其他服务占用。请在项目配置中更改对应的服务名，然后刷新。',
      'tool.nameConflict': '名称冲突，未加载',
      'tool.loaderConflict': '加载器名称冲突，未加载',
      'empty.all': '所有会话均未挂载项目 MCP 服务。',
      'status.connected': '已连接',
      'status.connecting': '连接中',
      'status.reconnecting': '重连中',
      'status.failed': '连接失败',
      'status.error': '异常',
      'status.inactive': '未启动',
      'hint.inactive': '当前仅预览项目配置，服务尚未启动。',
      'status.sleeping': '闲置休眠',
      'hint.sleeping': '仅保留工具目录，加载或调用时自动唤醒。',
      'loadingMode.on-demand': '按需加载',
      'loadingMode.eager': '全量挂载',
      'loadingMode.loaded-all': '已全量加载',
      'tool.loaded': '已加载',
      'tool.onDemand': '未加载',
      'tool.showFullNames': '显示完整工具名',
      'tool.hideFullNames': '隐藏完整工具名',
      'label.source': '配置文件',
      'label.target': '连接目标',
      'label.instructions': '服务说明',
      'label.retryPending': '等待重试',
      'label.retryLater': '等待下次检查',
      'noDesc': '（无描述）',
      'empty.tools': '该服务目前没有可列出的工具。',
      'expand': '展开详情',
      'collapse': '收起详情',
      'summary.project': '项目',
      'summary.asleep': '休眠中保留',
      'summary.projectTools': '项目工具',
      'summary.bySession': '已连接和休眠按连接去重，异常和已加载工具按会话统计。',
      'summary.preview': '仅预览',
      'scope.dsh': 'DSH 已连接',
      'scope.project': '项目服务',
      'scope.dshHint': '名称后的数字是 DSH 提供的工具数，不代表本会话已加载。',
      'scope.dshError': '无法读取 DSH 连接，当前只统计项目。',
      'scope.dshLoading': '正在读取 DSH 连接…',
      'scope.projectOnly': '仅统计项目连接',
      'scope.shared': '共享连接',
      'scope.nothing': '暂无已连接的服务。',
      'scope.noLoaded': '当前范围内没有已加载的项目工具。',
      'filter.sleeping': '项目休眠',
      'filter.loaded': '已加载工具',
      'filter.label': '筛选连接和工具',
      'label.details': '连接详情',
      'label.sources': '工具来源',
      'label.routeTools': '其他工具',
      'hint.sources': '按名称前缀分组，不代表上游连接状态。',
      'hint.kept': '连接已休眠，已加载的工具仍可直接调用，使用时自动唤醒。',
      'empty.preview': '此目录没有可预览的项目 MCP 服务。',
      'scope.showAll': '查看全部会话',
      'filter.reset': '返回全部服务',
      'hint.loaded': '只显示已加载的项目工具，包括休眠服务保留的工具。',
    };

    const en = {
      'section.title': 'MCP Servers',
      'button.details': 'View full details',
      'modal.title': 'MCP Status & Tools',
      'scope.current': 'Current session',
      'scope.all': 'All sessions',
      'refresh': 'Refresh',
      'refreshing': 'Refreshing…',
      'preview': 'Session not started. Previewing project settings and shared connections only. No servers are mounted here.',
      'close': 'Close',
      'summary.projectConnected': 'Connected in project',
      'summary.loaded': 'Loaded project tools',
      'search.placeholder': 'Search servers, sources, tools or descriptions…',
      'filter.all': 'All',
      'filter.connected': 'Connected',
      'filter.abnormal': 'Issues / reconnecting',
      'empty.session': 'This session has no project MCP servers.',
      'empty.filter': 'No matching servers or tools.',
      'configError': 'Invalid project MCP configuration. The list may include previously loaded servers. Fix the configuration and refresh.',
      'serverError.hostEnvironment': 'Project MCP cannot import credentials or variables from the host environment.',
      'serverError.missingTarget': 'Specify a command or an HTTP URL.',
      'serverError.invalidConfig': 'Invalid configuration for this project MCP server.',
      'loading': 'Loading MCP status…',
      'loadTimeout': 'MCP status timed out. Refresh to try again.',
      'loadUnavailable': 'MCP status is unavailable. Try again shortly.',
      'loadNetwork': 'Cannot reach the MCP status service. Check your connection.',
      'stale': 'Showing the last known status.',
      'staleCounts': 'Project counts are from the last successful summary.',
      'summary.staleCatalogs': 'Catalog refresh failures',
      'catalogStale': 'Tool catalog refresh failed. Showing the last known catalog.',
      'summary.nameConflicts': 'Tool name conflicts',
      'hint.nameConflicts': 'Other servers already use these names. Rename the affected servers in the project configuration, then refresh.',
      'tool.nameConflict': 'Not loaded: name conflict',
      'tool.loaderConflict': 'Not loaded: loader name conflict',
      'empty.all': 'No sessions have project MCP servers.',
      'status.connected': 'Connected',
      'status.connecting': 'Connecting',
      'status.reconnecting': 'Reconnecting',
      'status.failed': 'Failed',
      'status.error': 'Error',
      'status.inactive': 'Not started',
      'hint.inactive': 'Configuration preview only. This server has not started.',
      'status.sleeping': 'Idle sleep',
      'hint.sleeping': 'Catalog only. Loading or calling a tool wakes the connection.',
      'loadingMode.on-demand': 'On-demand',
      'loadingMode.eager': 'Eager',
      'loadingMode.loaded-all': 'All loaded',
      'tool.loaded': 'Loaded',
      'tool.onDemand': 'Not loaded',
      'tool.showFullNames': 'Show full tool names',
      'tool.hideFullNames': 'Hide full tool names',
      'label.source': 'Config',
      'label.target': 'Target',
      'label.instructions': 'Instructions',
      'label.retryPending': 'Retry scheduled',
      'label.retryLater': 'Waiting for next check',
      'noDesc': '(no description)',
      'empty.tools': 'No tools are currently listed for this server.',
      'expand': 'Expand',
      'collapse': 'Collapse',
      'summary.project': 'Project',
      'summary.asleep': 'Kept while sleeping',
      'summary.projectTools': 'Project tools',
      'summary.bySession': 'Connected and sleeping servers count once per connection. Issues and loaded tools count per session.',
      'summary.preview': 'Preview only',
      'scope.dsh': 'Connected in DSH',
      'scope.project': 'Project servers',
      'scope.dshHint': 'Counts next to names show tools offered by DSH, not tools loaded in this session.',
      'scope.dshError': 'DSH connections unavailable. Showing project counts only.',
      'scope.dshLoading': 'Reading DSH connections…',
      'scope.projectOnly': 'Project connections only',
      'scope.shared': 'Shared connection',
      'scope.nothing': 'No servers are connected.',
      'scope.noLoaded': 'No project tools are loaded in this scope.',
      'filter.sleeping': 'Sleeping (project)',
      'filter.loaded': 'Loaded tools',
      'filter.label': 'Filter connections and tools',
      'label.details': 'Connection details',
      'label.sources': 'Tool sources',
      'label.routeTools': 'Other tools',
      'hint.sources': 'Grouped by tool name prefix, not upstream connection status.',
      'hint.kept': 'Connection asleep. Loaded tools remain registered and wake it on use.',
      'empty.preview': 'No project MCP servers to preview here.',
      'scope.showAll': 'View all sessions',
      'filter.reset': 'Show all servers',
      'hint.loaded': 'Only loaded project tools are shown, including those retained while a server sleeps.',
    };

    const C = {
      bg1: 'var(--dsw-alias-bg-layer-1)',
      bg2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
    };

    function statusColor(status) {
      if (status === 'connected') return C.ok;
      if (status === 'sleeping') return C.brand;
      if (status === 'connecting' || status === 'reconnecting') return C.warn;
      if (status === 'failed' || status === 'error') return C.err;
      return C.idle;
    }

    function statusKey(status) {
      if (status === 'connected') return 'status.connected';
      if (status === 'inactive') return 'status.inactive';
      if (status === 'sleeping') return 'status.sleeping';
      if (status === 'connecting') return 'status.connecting';
      if (status === 'reconnecting') return 'status.reconnecting';
      if (status === 'failed') return 'status.failed';
      if (status === 'error') return 'status.error';
      return 'status.connecting';
    }

    async function fetchStatus(sessionId, signal, retryFailed, summaryOnly, previewOnly) {
      let url = sessionId ? API + '?sessionId=' + encodeURIComponent(sessionId) : API;
      if (!sessionId && !summaryOnly) url += '?compact=1';
      // Never send a live retry for a preview, even to hosts unaware of this option.
      if (retryFailed && sessionId && previewOnly) url += '&refreshPreview=1';
      else if (retryFailed) url += (url.includes('?') ? '&' : '?') + 'retryFailed=1';
      if (summaryOnly) url += (url.includes('?') ? '&' : '?') + 'summary=1';
      const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal });
      const data = response.ok ? await response.json() : null;
      if (!Array.isArray(data?.catalogs)) return data;
      // Expand only the shared pools. Old hosts, summaries and scoped views
      // already include the usual per-session snapshot and need no conversion.
      const { catalogs, ...full } = data;
      for (const session of full.sessions) {
        session.servers = session.servers.map(server => {
          if (server.catalogIndex === undefined) return server;
          const { catalogIndex, loadedNames, ...meta } = server;
          const rows = catalogs[catalogIndex];
          if (!loadedNames.length) return { ...meta, tools: rows };
          const names = new Set(loadedNames);
          const loaded = [], rest = [];
          for (const row of rows) {
            if (names.has(row.rawName)) loaded.push({ ...row, loaded: true });
            else rest.push(row);
          }
          return { ...meta, tools: loaded.concat(rest) };
        });
      }
      return full;
    }

    // Share one request and one schedule per session (empty key = all sessions).
    function createStatusPoller(request, page) {
      const groups = new Map();
      const isHeader = (intervalMs) => intervalMs === 5000;

      // Compare the displayed fields, not timestamps or pool activity. Stop at
      // the first difference without serializing the entire tool catalog.
      const summaryKeys = [
        'totalServers', 'connectedServers', 'sleepingServers', 'failedServers', 'reconnectingServers',
        'totalTools', 'loadedTools', 'sleepingLoadedTools', 'staleCatalogs', 'nameConflicts',
      ];
      const serverKeys = [
        'serverName', 'rawKey', 'target', 'sourceFile', 'transport', 'status', 'error', 'errorCode',
        'instructions', 'magpieHub', 'loadingMode', 'toolCount', 'loadedToolCount', 'catalogStale',
      ];
      function sameList(a, b, equal, pairs) {
        if (a === b) return true;
        if (!a || !b || a.length !== b.length) return false;
        return a.every((item, i) => equal(item, b[i], pairs));
      }
      function sameTool(a, b) {
        return a.rawName === b.rawName && a.fullName === b.fullName &&
          a.loaded === b.loaded && a.description === b.description;
      }
      function sameTools(a, b, pairs) {
        if (!pairs || !a?.length || !b) return sameList(a, b, sameTool);
        // A shared catalog can split between polls. Only reuse a comparison
        // for the exact pair of lists, never just the old list or server name.
        const matches = pairs.get(a);
        if (matches?.has(b)) return true;
        if (!sameList(a, b, sameTool)) return false;
        if (matches) matches.add(b);
        else pairs.set(a, new Set([b]));
        return true;
      }
      function sameServer(a, b, pairs) {
        return serverKeys.every(k => a[k] === b[k]) &&
          !!a.nextRetryAtMs === !!b.nextRetryAtMs && (a.attempt > 0) === (b.attempt > 0) &&
          sameList(a.nameConflicts, b.nameConflicts, Object.is) &&
          sameTools(a.tools, b.tools, pairs);
      }
      function sameSession(a, b, pairs) {
        return a.sessionId === b.sessionId && a.cwd === b.cwd &&
          (a.preview === true) === (b.preview === true) &&
          (a.configError === true) === (b.configError === true) &&
          summaryKeys.every(k => a.summary?.[k] === b.summary?.[k]) &&
          sameList(a.servers, b.servers, sameServer, pairs);
      }

      function createGroup(key) {
        const listeners = new Map();
        let state = { key, data: null, error: null, loading: true };
        let summaryData = false;
        let completedAt = null;
        let timer, deadline, controller;
        let manual = false;
        let refreshing = false; // Covers both a queued refresh and its request.

        // Only the 5 s header subscriber can use compact snapshots.
        const headerOnly = () => isHeader(Math.min(...listeners.values()));
        function snapshot(intervalMs) {
          if (isHeader(intervalMs)) return state;
          // A summary confirms counts for this key, never the contents of a panel.
          if (summaryData) return { ...state, data: null, countData: state.data, loading: !state.error, refreshing };
          return { ...state, refreshing };
        }

        function unchanged(summaryOnly, data, error) {
          if (state.loading || state.error !== error) return false;
          if (error) return true; // The same failure retains the same last good snapshot.
          const pairs = !key && !summaryOnly && data.sessions.length > 1 ? new Map() : null;
          return summaryData === summaryOnly &&
            state.data.connections?.connected === data.connections?.connected &&
            state.data.connections?.sleeping === data.connections?.sleeping &&
            sameList(state.data.sessions, data.sessions, sameSession, pairs);
        }

        function schedule() {
          clearTimeout(timer);
          if (controller || !listeners.size || page.hidden) return;
          if (completedAt === null) return load(false);
          const interval = Math.min(...listeners.values());
          const delay = Math.max(0, completedAt + interval - Date.now());
          timer = setTimeout(() => load(false), delay);
        }

        async function load(retry) {
          clearTimeout(timer);
          if (!listeners.size || (page.hidden && !retry) || controller) return;
          manual = retry;
          const summaryOnly = headerOnly();
          controller = new AbortController();
          const { signal } = controller;
          let timedOut = false;
          deadline = setTimeout(() => { timedOut = true; controller.abort(); }, retry ? 20000 : 15000);
          let data;
          let error = null;
          try {
            const previewOnly = retry && !!key && state.data?.sessions[0]?.preview === true;
            const json = await request(key, signal, retry, summaryOnly, previewOnly);
            if (json?.ok === true && Array.isArray(json.sessions)) data = json;
            else if (json?.ok === false && json.code === 'configError') error = 'configError';
            else error = 'loadUnavailable';
          } catch (err) {
            error = err instanceof SyntaxError ? 'loadUnavailable' : 'loadNetwork';
          } finally {
            clearTimeout(deadline);
            controller = null;
            if (retry) refreshing = false;
          }
          if (!listeners.size) return;
          if (!signal.aborted || timedOut) {
            completedAt = summaryOnly && !headerOnly() ? null : Date.now();
            if (timedOut) error = 'loadTimeout';
            if (retry || !unchanged(summaryOnly, data, error)) {
              if (!error) summaryData = summaryOnly;
              state = { key, data: error ? state.data : data, error, loading: false };
              for (const [publish, ms] of listeners) publish(snapshot(ms));
            }
          }
          if (refreshing) return load(true);
          schedule();
        }

        function onVisibility() {
          clearTimeout(timer);
          completedAt = null;
          if (!page.hidden) return load(false);
          if (!manual) {
            clearTimeout(deadline);
            controller?.abort();
          }
        }

        page.addEventListener('visibilitychange', onVisibility);
        return {
          refresh() {
            if (refreshing) return;
            refreshing = true;
            for (const [publish, ms] of listeners) {
              if (!isHeader(ms)) publish(snapshot(ms));
            }
            // A slow automatic preview must not postpone the click until the
            // session is live. Its load() will start the one pending refresh.
            if (key && controller) {
              controller.abort();
              return;
            }
            return load(true);
          },
          subscribe(intervalMs, listener) {
            if (!isHeader(intervalMs) && headerOnly()) completedAt = null;
            listeners.set(listener, intervalMs);
            listener(snapshot(intervalMs));
            // Let a panel mounting in the same commit upgrade the first request.
            if (isHeader(intervalMs) && listeners.size === 1) Promise.resolve().then(schedule);
            else schedule();
            return () => {
              if (!listeners.delete(listener)) return;
              if (listeners.size) {
                schedule();
                return;
              }
              groups.delete(key);
              page.removeEventListener('visibilitychange', onVisibility);
              clearTimeout(timer);
              clearTimeout(deadline);
              controller?.abort();
            };
          },
        };
      }

      return {
        subscribe(key, intervalMs, listener) {
          if (!groups.has(key)) groups.set(key, createGroup(key));
          return groups.get(key).subscribe(intervalMs, listener);
        },
        refresh: (key) => groups.get(key)?.refresh(),
      };
    }

    const statusPoller = createStatusPoller(fetchStatus, document);

    function useMcpStatus(sessionId, intervalMs) {
      const key = sessionId || '';
      const [state, setState] = React.useState(null);
      // Read the shared snapshot before painting a newly opened panel or scope.
      React.useLayoutEffect(() => statusPoller.subscribe(key, intervalMs, setState), [key, intervalMs]);
      return {
        ...(state?.key === key ? state : { data: null, error: null, loading: true }),
        refresh: () => statusPoller.refresh(key),
      };
    }

    function Badge({ text, color, title }) {
      return h('span', {
        title,
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4,
          padding: '1px 7px', borderRadius: 999, fontSize: 11, lineHeight: '17px',
          // Status colors are accents; small text needs the theme's label contrast.
          color: C.text,
          background: 'color-mix(in srgb, ' + (color || C.muted) + ' 11%, transparent)',
          border: '1px solid color-mix(in srgb, ' + (color || C.muted) + ' 24%, transparent)',
          boxSizing: 'border-box', maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere', flexShrink: 0,
        },
      }, text);
    }

    function StatusDot({ color, size = 8 }) {
      return h('span', {
        'aria-hidden': true,
        style: { width: size, height: size, borderRadius: '50%', background: color, display: 'inline-block', flexShrink: 0 },
      });
    }

    // A single authorized DSH stream for the page. It describes the host, not any
    // one agent's registrations, and never crosses the project's loopback API.
    function createHostConnections() {
      const listeners = new Set();
      let remote, active, snapshot = null;

      function publish(value) {
        snapshot = value;
        for (const notify of listeners) notify();
      }

      async function follow(api, subscription) {
        try {
          const stream = subscription.stream = api.$stream({
            name: 'Project MCP: DSH connections',
            open: signal => api.mcpManager.watch(signal),
            ended: () => new Error('MCP status stream ended'),
            carrierFailed: () => {
              if (active === subscription && !snapshot?.loading) publish({ loading: true });
            },
          });
          for await (const frame of stream) {
            if (active !== subscription) return;
            // Retain neither authorization details nor removed or disabled entries.
            const servers = frame.value
              .filter(row => row.configured && row.status.state === 'connected')
              .map(({ name, status }) => ({ name, toolCount: status.toolCount }))
              .sort((a, b) => a.name.localeCompare(b.name));
            frame.accept();
            const prev = snapshot?.servers;
            if (prev?.length === servers.length && servers.every((s, i) =>
              s.name === prev[i].name && s.toolCount === prev[i].toolCount)) continue;
            publish({ servers });
          }
        } catch {
          if (active === subscription) publish({ error: true });
        }
      }

      function start() {
        if (!remote || !listeners.size || active) return;
        active = {};
        publish({ loading: true });
        void follow(remote, active);
      }

      function stop() {
        const old = active;
        active = null;
        if (snapshot) publish(null);
        if (old?.stream) void old.stream.dispose().catch(() => {
          console.warn('Project MCP: could not close the DSH status stream');
        });
      }

      return {
        mount(ctx) {
          // Namespace and parent service must both be declared. The project
          // slots still work when the manager is missing or access is denied.
          return ctx.inject(['remote', 'remote:mcpManager', 'remoteAccess'], scope => {
            scope.remoteAccess.whenAccess('mcpManager/watch', () => {
              remote = scope.remote;
              start();
              return () => { remote = null; stop(); };
            });
          });
        },
        subscribe(notify) {
          listeners.add(notify);
          start();
          return () => {
            listeners.delete(notify);
            if (!listeners.size) stop();
          };
        },
        read: () => snapshot,
        retry() {
          if (snapshot?.error) { stop(); start(); }
        },
      };
    }

    const hostConnections = createHostConnections();
    function useHostConnections() {
      return React.useSyncExternalStore(hostConnections.subscribe, hostConnections.read);
    }

    // Count each attached pool once. Registration counts, unlike connections,
    // belong to individual sessions. Shared pools in a preview are not mounted.
    function summarize(data, host) {
      const counts = {
        dsh: host?.servers?.length ?? null, project: data ? 0 : null,
        sleeping: 0, loaded: 0, retained: 0, tools: 0, abnormal: 0,
      };
      for (const session of data?.sessions || []) {
        const s = session.summary || {};
        counts.abnormal += (s.failedServers || 0) + (s.reconnectingServers || 0);
        if (session.preview) continue;
        counts.project += s.connectedServers || 0;
        counts.sleeping += s.sleepingServers || 0;
        counts.loaded += s.loadedTools || 0;
        counts.retained += s.sleepingLoadedTools || 0;
        counts.tools += s.totalTools || 0;
      }
      counts.project = data?.connections?.connected ?? counts.project;
      counts.sleeping = data?.connections?.sleeping ?? counts.sleeping;
      return counts;
    }

    // Preserve a confirmed zero. The two sources can finish independently.
    function connectionValues(counts, host, error) {
      return {
        dsh: host ? counts.dsh ?? (host.loading ? '…' : '—') : null,
        project: counts.project ?? (error ? '—' : '…'),
      };
    }

    function connectionLabels(counts, host, error, t) {
      const { dsh, project } = connectionValues(counts, host, error);
      const labels = [];
      if (dsh !== null) labels.push('DSH ' + dsh);
      labels.push(t('summary.project') + ' ' + project);
      return labels;
    }

    // A document portal receives keys even while the composer has focus.
    // Some IMEs finish composition before delivering the closing keydown.
    function createSummaryKeys() {
      let composing = false, ended = false;
      return {
        compositionstart() { composing = true; },
        compositionend() { composing = false; ended = true; },
        keyup() { ended = false; },
        dismisses(event) {
          const ime = composing || ended || event.isComposing || event.keyCode === 229;
          ended = false;
          return !ime && !event.defaultPrevented && event.key === 'Escape';
        },
      };
    }

    // Keep the trigger reachable even when neither side fits the full card.
    function summaryMaxHeight(anchor, viewHeight) {
      return Math.max(0, Math.max(anchor.top, viewHeight - anchor.bottom) - 8);
    }

    function placeSummary(anchor, width, height, viewWidth, viewHeight) {
      const clamp = (value, limit) => Math.max(8, Math.min(value, limit - 8));
      const below = viewHeight - anchor.bottom;
      const top = below >= height + 8 || below >= anchor.top ? anchor.bottom : anchor.top - height;
      return {
        left: clamp((anchor.left + anchor.right - width) / 2, viewWidth - width),
        top: clamp(top, viewHeight - height),
      };
    }

    function matchingServers(session, filter, needle) {
      const matches = [];
      // Ignore the shared namespace unless the query explicitly names something after it.
      const fullNameStart = /^mcp__./.test(needle) ? 0 : 'mcp__'.length;
      const includes = (text, start) => text?.toLowerCase().includes(needle, start);
      for (const server of session.servers || []) {
        const { status } = server;
        if (filter === 'connected' || filter === 'sleeping') {
          if (session.preview || status !== filter) continue;
        }
        if (filter === 'abnormal' && !['failed', 'error', 'reconnecting'].includes(status)) continue;
        let tools = server.tools || [];
        if (filter === 'loaded') {
          if (session.preview) continue;
          tools = tools.filter(tool => tool.loaded);
          if (!tools.length) continue;
        }
        let defaultOpen = filter === 'loaded';
        let detailsOnly = false;
        if (needle && !includes(server.rawKey) && !includes(server.serverName)) {
          tools = tools.filter(tool => includes(tool.rawName) || includes(tool.fullName, fullNameStart) || includes(tool.description));
          if (!tools.length) {
            if (filter === 'loaded' || !(includes(server.target) || includes(server.instructions))) continue;
            detailsOnly = true;
          }
          defaultOpen = true;
        }
        const priority = status === 'connected' ? 0 : server.loadedToolCount ? 1 : status === 'sleeping' ? 2 : 3;
        matches.push({ server, tools, priority, defaultOpen, detailsOnly });
      }
      return matches.sort((a, b) => a.priority - b.priority);
    }

    // Only a confirmed Magpie hub uses names as source hints. Ambiguous names
    // stay in the catalog; a source is not a separately verified connection.
    function groupSources(server, tools) {
      if (!server.magpieHub) return null;
      const groups = new Map();
      for (const tool of tools) {
        const parts = tool.rawName.split('__');
        const source = parts.length === 2 && parts[1] && /^[a-zA-Z0-9_-]+$/.test(parts[0]) ? parts[0] : '';
        if (!groups.has(source)) groups.set(source, []);
        groups.get(source).push(tool);
      }
      const names = [...groups.keys()].filter(Boolean).sort();
      return names.length ? { groups, names } : null;
    }

    // Use the unfiltered project snapshot so searching never reassigns a label.
    // Only duplicate directories need titles from the local DSH session list.
    function sessionLabels(sessions, byId) {
      const labels = new Map();
      const directories = new Map();
      for (const { cwd, sessionId } of sessions || []) {
        if (!directories.has(cwd)) directories.set(cwd, []);
        directories.get(cwd).push(sessionId);
      }
      for (const ids of directories.values()) {
        if (ids.length < 2) continue;
        const titles = new Map(), suffixes = new Map();
        for (const id of ids) {
          const title = byId?.[id]?.displayTitle?.trim();
          const suffix = id.slice(-8);
          labels.set(id, title);
          titles.set(title, (titles.get(title) || 0) + 1);
          suffixes.set(suffix, (suffixes.get(suffix) || 0) + 1);
        }
        for (const id of ids) {
          const title = labels.get(id);
          if (title && titles.get(title) === 1) continue;
          const suffix = id.slice(-8);
          labels.set(id, (title ? title + ' · ' : '') + '#' + (suffixes.get(suffix) > 1 ? id : suffix));
        }
        // A literal title can itself match another session's generated label.
        if (new Set(ids.map(id => labels.get(id))).size !== ids.length) {
          for (const id of ids) labels.set(id, '#' + id);
        }
      }
      return labels;
    }

    function sameSessionLabels(a, b) {
      if (a === b) return true;
      if (!a || !b || a.size !== b.size) return false;
      for (const [id, label] of a) if (b.get(id) !== label) return false;
      return true;
    }

    // A host hit does not suppress the empty project state in the default view.
    function selectView(data, host, scopeAll, filter, search, error) {
      const needle = search.trim().toLowerCase();
      const showHost = filter === 'all' || filter === 'connected';
      const connected = showHost && host?.servers
        ? host.servers.filter(s => s.name.toLowerCase().includes(needle)) : [];
      const blocks = (data?.sessions || []).map(session => ({
        session, matches: matchingServers(session, filter, needle),
        warning: !!(session.configError || session.summary?.staleCatalogs || session.summary?.nameConflicts),
      }))
        .filter(b => b.matches.length || b.warning || b.session.preview)
        .sort((a, b) => (a.matches[0]?.priority ?? 4) - (b.matches[0]?.priority ?? 4));
      const filtered = !!needle || filter !== 'all';
      const complete = data && !error && !(showHost && (host?.loading || host?.error));
      // Keep warnings visible, but only a real match can satisfy a filter.
      const hasResults = blocks.some(b => b.matches.length) ||
        (filtered ? connected.length > 0 : blocks.some(b => b.warning));
      let empty;
      if (complete && !hasResults) {
        if (needle) empty = 'empty.filter';
        else if (filter === 'loaded') empty = 'scope.noLoaded';
        else if (filter === 'connected') empty = 'scope.nothing';
        else if (filtered) empty = 'empty.filter';
        else if (blocks.some(b => b.session.preview)) empty = 'empty.preview';
        else empty = scopeAll ? 'empty.all' : 'empty.session';
      }
      return { needle, connected, blocks, filtered, empty, showHost };
    }

    function hasFullName(tool) {
      return !!tool.fullName && tool.fullName !== tool.rawName;
    }

    function warningCount(session, key, t) {
      const count = session?.summary?.[key];
      return count ? t('summary.' + key) + ' ' + count : null;
    }

    function projectWarning(data, error, t) {
      const session = data?.sessions[0];
      return [
        readWarning(error, data, t) || (data?.sessions.some(s => s.configError) && t('configError')),
        warningCount(session, 'staleCatalogs', t),
        warningCount(session, 'nameConflicts', t),
      ].filter(Boolean).join(' · ');
    }

    function readWarning(error, data, t, countData) {
      if (!error) return null;
      const note = data ? 'stale' : countData ? 'staleCounts' : null;
      return note ? t(error) + ' ' + t(note) : t(error);
    }

    // Never infer a configuration failure from a remote server’s message.
    function serverErrorText({ errorCode, error }, t) {
      const key = 'serverError.' + errorCode;
      return Object.hasOwn(en, key) ? t(key) : error;
    }

    function toolStatusFor(server) {
      const names = server.nameConflicts && new Set(server.nameConflicts);
      const loaderBlocked = server.loadingMode !== 'eager' && names?.has('mcp__' + server.serverName + '__load_tools');
      return tool => {
        if (tool.loaded) return 'tool.loaded';
        if (names?.has(tool.fullName)) return 'tool.nameConflict';
        return loaderBlocked ? 'tool.loaderConflict' : 'tool.onDemand';
      };
    }

    function ToolList({ server, tools, t, empty, showFullNames }) {
      if (!tools.length) return h('div', { style: noteStyle }, t(empty));
      const statusFor = toolStatusFor(server);
      function toolBadge(tool) {
        const key = statusFor(tool);
        return h(Badge, { text: t(key), color: tool.loaded ? C.ok : key === 'tool.onDemand' ? C.muted : C.warn });
      }
      return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 5, marginTop: 8,
        maxHeight: 'min(42vh, 360px)', overflowY: 'auto' } },
        tools.map(tool => h('div', { key: tool.fullName, style: { background: C.bg2, borderRadius: 6, padding: '6px 9px' } },
          h('div', { style: wrapStyle },
            h('code', { title: tool.fullName, style: { fontWeight: 600, overflowWrap: 'anywhere' } }, tool.rawName),
            toolBadge(tool),
          ),
          showFullNames && hasFullName(tool) ? h('code', { style: { ...noteStyle, display: 'block', color: C.text,
            whiteSpace: 'normal', userSelect: 'all', WebkitUserSelect: 'all', cursor: 'text' } }, tool.fullName) : null,
          h('div', { style: { ...noteStyle, whiteSpace: 'pre-wrap' } }, tool.description || t('noDesc')),
        )),
      );
    }

    function ServerCard({ server, tools, preview, defaultOpen, detailsOnly, t }) {
      const [open, setOpen] = React.useState(defaultOpen);
      const [source, setSource] = React.useState(null);
      const [showFullNames, setShowFullNames] = React.useState(false);
      const { status, loadedToolCount, toolCount } = server;
      const sleeping = status === 'sleeping';
      const color = statusColor(status);
      const label = t(statusKey(status));
      const sources = React.useMemo(() => groupSources(server, tools), [server, tools]);
      const selected = sources?.groups.has(source) ? source : null;
      const list = selected === null ? tools : sources.groups.get(selected);
      const retained = !open && loadedToolCount > 0 ? tools.filter(tool => tool.loaded) : [];
      const retry = server.nextRetryAtMs ? 'label.retryPending' : status === 'failed' && server.attempt > 0 ? 'label.retryLater' : null;

      function sourceButton(name) {
        const active = open && selected === name;
        const text = name === null ? t('filter.all') : name || t('label.routeTools');
        const count = name === null ? tools.length : sources.groups.get(name).length;
        return h('button', {
          key: name, type: 'button', 'aria-pressed': active, style: choiceStyle(active),
          onClick: () => { setSource(name); setOpen(true); },
        }, text + ' · ' + count);
      }

      return h('div', { style: {
        border: '1px solid ' + C.border, borderRadius: 9, background: C.bg1,
        marginBottom: 8, padding: '0 12px 10px', fontSize: 12, overflowWrap: 'anywhere',
      } },
        h('button', {
          type: 'button', 'aria-expanded': open, title: t(open ? 'collapse' : 'expand'),
          onClick: () => { setSource(null); setOpen(!open); },
          style: { ...wrapStyle, width: '100%', textAlign: 'left', background: 'transparent', border: 0,
            cursor: 'pointer', padding: '10px 0 2px', color: C.text, font: 'inherit', overflowWrap: 'anywhere' },
        },
          h(StatusDot, { color }),
          h('strong', { style: { fontSize: 13.5 } }, server.rawKey || server.serverName),
          h(Badge, { text: preview && ['connected', 'sleeping'].includes(status) ? t('scope.shared') + ' · ' + label : label, color }),
          h('span', { style: { color: C.muted, fontSize: 11.5 } }, t('loadingMode.' + (server.loadingMode || 'on-demand'))),
          h('span', { style: { marginLeft: 'auto', color: loadedToolCount ? C.brand : C.muted } },
            t('tool.loaded') + ' ' + loadedToolCount + ' / ' + toolCount),
          h('span', { 'aria-hidden': true, style: { color: C.muted } }, open ? '▾' : '▸'),
        ),
        sleeping && !preview ? h('div', { style: noteStyle }, t(loadedToolCount ? 'hint.kept' : 'hint.sleeping')) : null,
        retained.length ? h('div', { style: { ...wrapStyle, marginTop: 6 } },
          retained.slice(0, 4).map(tool => h('code', { key: tool.fullName, title: tool.description, style: { color: C.text,
            background: C.bg2, borderRadius: 4, padding: '2px 5px', fontSize: 11.5 } }, tool.rawName)),
          retained.length > 4 ? h('button', { type: 'button', onClick: () => setOpen(true),
            title: t('expand'), style: choiceStyle(false) }, '+' + (retained.length - 4)) : null,
        ) : null,
        server.error ? h('div', { style: { ...errorStyle, whiteSpace: 'pre-wrap' } }, serverErrorText(server, t)) : null,
        server.catalogStale ? h('div', { role: 'status', style: warningStyle }, t('catalogStale')) : null,
        retry ? h('div', { style: warningStyle }, t(retry)) : null,
        sources ? h('div', { style: { marginTop: 8 } },
          h('div', { style: { ...noteStyle, marginBottom: 4 } },
            t('label.sources') + ' ' + sources.names.length + ' · ' + t('hint.sources')),
          h('div', { role: 'group', 'aria-label': t('label.sources'), style: wrapStyle },
            sourceButton(null), sources.names.map(sourceButton), sources.groups.has('') ? sourceButton('') : null),
        ) : null,
        open ? h(React.Fragment, null,
          h('div', { style: { ...wrapStyle, alignItems: 'baseline', marginTop: 8 } },
            h('details', { open: detailsOnly || undefined, style: { ...noteStyle, flex: '1 1 160px', minWidth: 0, marginTop: 0 } },
              h('summary', { style: { cursor: 'pointer' } }, t('label.details') + ' · ' + server.transport),
              server.target ? h('div', null, t('label.target') + ': ' + server.target) : null,
              server.sourceFile ? h('div', null, t('label.source') + ': ' + server.sourceFile) : null,
              server.instructions ? h('div', { style: { whiteSpace: 'pre-wrap' } }, t('label.instructions') + ': ' + server.instructions) : null,
            ),
            !detailsOnly && list.some(hasFullName) ? h('button', {
              type: 'button', 'aria-expanded': showFullNames, style: { ...choiceStyle(showFullNames), minHeight: 28 },
              onClick: () => setShowFullNames(show => !show),
            }, t(showFullNames ? 'tool.hideFullNames' : 'tool.showFullNames')) : null,
          ),
          detailsOnly ? null : h(ToolList, { server, tools: list, t, showFullNames, empty: status === 'inactive' ? 'hint.inactive' : 'empty.tools' }),
        ) : null,
      );
    }

    const wrapStyle = { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 };
    const noteStyle = { color: C.muted, fontSize: 11.5, lineHeight: 1.5, marginTop: 4, overflowWrap: 'anywhere' };
    const warningStyle = { ...noteStyle, color: C.text, borderInlineStart: '2px solid ' + C.warn, paddingInlineStart: 6 };
    const errorStyle = { ...warningStyle, borderInlineStart: '2px solid ' + C.err };

    function choiceStyle(active) {
      return {
        ...btnStyle(C), padding: '4px 9px', fontSize: 11.5, overflowWrap: 'anywhere',
        background: active ? 'color-mix(in srgb, ' + C.brand + ' 10%, transparent)' : 'transparent',
        color: active ? C.brand : C.text, borderColor: active ? C.brand : C.border,
      };
    }

    function HostServers({ servers, total, t }) {
      return h('section', { style: { marginBottom: 14 } },
        h('div', { style: wrapStyle },
          h(StatusDot, { color: C.ok }),
          h('strong', { style: { fontSize: 12 } }, t('scope.dsh') + ' ' + servers.length,
            servers.length < total ? ' / ' + total : null),
          h('span', { style: { color: C.muted, fontSize: 11.5 } }, t('scope.dshHint')),
        ),
        h('div', { style: { ...wrapStyle, marginTop: 6 } }, servers.map(server =>
          h('span', { key: server.name, style: { padding: '4px 8px', borderRadius: 6, background: C.bg2,
            fontSize: 12, overflowWrap: 'anywhere' } }, server.name,
            h('span', { style: { color: C.muted, marginLeft: 6 } }, server.toolCount)),
        )),
      );
    }

    // Use all affected servers in this session, not just the current filter hits.
    function NameConflicts({ session, t }) {
      return h('div', { role: 'status', style: { ...warningStyle, marginBottom: 6 } },
        h(Badge, { text: warningCount(session, 'nameConflicts', t), color: C.warn }),
        ' ', t('hint.nameConflicts'),
        h('div', { style: { maxHeight: 'min(22vh, 128px)', overflowY: 'auto' } },
          session.servers?.map(s => s.nameConflicts?.length ? h('div', { key: s.serverName },
            (s.rawKey || s.serverName) + ': ',
            h('code', { style: { whiteSpace: 'normal', overflowWrap: 'anywhere', userSelect: 'text' } }, s.nameConflicts.join(' · ')),
          ) : null)),
      );
    }

    // Keep filters in view only when there is room for a usable results pane.
    // Otherwise the entire body scrolls, including notices and empty-state actions.
    const dialogCss = `
      .magpie-mcp-body > * { flex: none; }
      .magpie-mcp-body input[type="search"] { font-size: 12px; }
      @media (pointer: coarse) {
        .magpie-mcp-body input[type="search"] { font-size: 16px; }
      }
      @container magpie-mcp (min-width: 32rem) and (min-height: 20rem) {
        .magpie-mcp-body > .magpie-mcp-results { flex: 1; min-height: 8rem; overflow-y: auto; }
      }
    `;

    function StatusBody({ propsSessionId, t, useSessions = select => select() }) {
      const [scopeAll, setScopeAll] = React.useState(!propsSessionId);
      const [search, setSearch] = React.useState('');
      const [filter, setFilter] = React.useState('all');
      const allSessionsButton = React.useRef(null);
      const allServersButton = React.useRef(null);
      const effectiveId = scopeAll ? undefined : propsSessionId;
      const { data, countData = data, error, loading, refreshing, refresh } = useMcpStatus(effectiveId, 3000);
      const host = useHostConnections();
      const labels = useSessions(
        state => scopeAll && data ? sessionLabels(data.sessions, state?.byId) : null,
        sameSessionLabels,
      );
      const counts = summarize(countData, host);
      const connections = connectionLabels(counts, host, error, t).join(' · ');
      const { needle, connected, blocks, filtered, empty, showHost } = selectView(data, host, scopeAll, filter, search, error);
      const busy = loading || (showHost && host?.loading);

      return h('div', { className: 'magpie-mcp-body', style: {
        display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, flex: 1, padding: 14,
        container: 'magpie-mcp / size', overflowY: 'auto', overscrollBehavior: 'contain',
      } },
        h('div', { style: wrapStyle },
          propsSessionId ? h('div', { style: { display: 'inline-flex', border: '1px solid ' + C.border, borderRadius: 7 } },
            [false, true].map(all => h('button', {
              ref: all ? allSessionsButton : undefined,
              key: String(all), type: 'button', 'aria-pressed': scopeAll === all,
              onClick: () => setScopeAll(all), style: segBtnStyle(scopeAll === all, C),
            }, t(all ? 'scope.all' : 'scope.current'))),
          ) : null,
          h('input', {
            type: 'search', value: search, onChange: e => setSearch(e.target.value),
            placeholder: t('search.placeholder'), 'aria-label': t('search.placeholder'),
            style: { flex: '1 1 185px', minWidth: 0, boxSizing: 'border-box', padding: '6px 10px',
              borderRadius: 7, border: '1px solid ' + C.border, background: C.bg2, color: C.text },
          }),
          h('button', {
            type: 'button', disabled: refreshing, 'aria-busy': refreshing,
            onClick: () => { hostConnections.retry(); refresh(); },
            style: { ...btnStyle(C), marginLeft: 'auto', cursor: refreshing ? 'progress' : 'pointer' },
          }, t(refreshing ? 'refreshing' : 'refresh')),
        ),
        h('div', { role: 'group', 'aria-label': t('filter.label'), style: wrapStyle },
          ['all', 'connected', 'sleeping', 'loaded', 'abnormal'].map(key => h('button', {
            ref: key === 'all' ? allServersButton : undefined,
            key, type: 'button', onClick: () => setFilter(key), 'aria-pressed': filter === key,
            style: choiceStyle(filter === key),
          }, t('filter.' + key), key === 'connected' ? ' · ' + connections :
            key !== 'all' && countData ? ' ' + counts[key] : null)),
          !host && showHost ? h('span', { style: noteStyle }, t('scope.projectOnly')) : null,
          scopeAll ? h('span', { style: noteStyle }, t('summary.bySession')) : null,
        ),
        filter === 'loaded' ? h('div', { style: noteStyle }, t('hint.loaded')) : null,
        error ? h('div', { role: 'status', style: errorStyle }, readWarning(error, data, t, countData)) : null,
        showHost && host?.error ? h('div', { role: 'status', style: warningStyle }, t('scope.dshError')) : null,
        h('div', { className: 'magpie-mcp-results', style: { paddingRight: 3 } },
          connected.length ? h(HostServers, { servers: connected, total: host.servers.length, t }) : null,
          busy ? h('div', { role: 'status', style: noteStyle }, t(loading ? 'loading' : 'scope.dshLoading')) : null,
          blocks.map(({ session, matches }) => h('section', { key: session.sessionId, style: { marginBottom: 12 } },
            h('div', { style: { ...wrapStyle, fontSize: 12, marginBottom: 6 } },
              h('strong', { title: session.cwd, style: { overflowWrap: 'anywhere' } },
                (scopeAll && session.cwd) || t('scope.project'),
                labels?.has(session.sessionId) ? ' · ' + labels.get(session.sessionId) : null),
              scopeAll && session.sessionId === propsSessionId ? h(Badge, { text: t('scope.current'), color: C.brand }) : null,
              session.preview ? h(Badge, { text: t('summary.preview') }) : null,
              session.summary?.staleCatalogs ? h(Badge, { text: warningCount(session, 'staleCatalogs', t), color: C.warn }) : null,
              h('span', { style: { fontSize: 11.5, color: C.muted } },
                summaryLabel(session, t)),
            ),
            session.preview ? h('div', { style: noteStyle }, t('preview')) : null,
            session.configError && error !== 'configError'
              ? h('div', { role: 'status', style: warningStyle }, t('configError')) : null,
            session.summary?.nameConflicts ? h(NameConflicts, { session, t }) : null,
            matches.map(({ server, tools, defaultOpen, detailsOnly }) => h(ServerCard, {
              // Explicit view changes reset an old disclosure; polling does not.
              key: JSON.stringify([server.serverName, server.sourceFile, filter, needle]),
              server, tools, preview: session.preview, t, defaultOpen, detailsOnly,
            })),
          )),
          empty ? h('div', { style: { ...wrapStyle, ...noteStyle, padding: '12px 0' } },
            h('span', { role: 'status' }, t(empty)),
            filtered ? h('button', { type: 'button', style: btnStyle(C),
              onClick: () => { setFilter('all'); setSearch(''); allServersButton.current.focus(); },
            }, t('filter.reset')) : null,
            !scopeAll && !needle ? h('button', { type: 'button', style: btnStyle(C),
              onClick: () => { setScopeAll(true); allSessionsButton.current.focus(); },
            }, t('scope.showAll')) : null,
          ) : null,
        ),
      );
    }

    function summaryLabel(session, t) {
      const s = session.summary || {};
      if (session.preview) return t('summary.projectTools') + ' ' + (s.totalTools || 0);
      const parts = [
        t('summary.projectConnected') + ' ' + (s.connectedServers || 0),
        t('tool.loaded') + ' ' + (s.loadedTools || 0) + ' / ' + (s.totalTools || 0),
      ];
      if (s.sleepingLoadedTools) parts.push(t('summary.asleep') + ' ' + s.sleepingLoadedTools);
      return parts.join(' · ');
    }

    function btnStyle(Cx) {
      return {
        fontFamily: 'inherit',
        padding: '4px 10px', borderRadius: 7, border: '1px solid ' + Cx.border,
        background: Cx.bg2, color: Cx.text, fontSize: 12, cursor: 'pointer',
      };
    }

    function segBtnStyle(active, Cx) {
      return {
        fontFamily: 'inherit',
        padding: '4px 9px', border: 'none', fontSize: 11.5, cursor: 'pointer',
        background: active ? Cx.bg2 : 'transparent',
        color: active ? Cx.text : Cx.muted,
        fontWeight: active ? 600 : 400,
      };
    }

    // Closing the native dialog and dismissing the floating sidebar can both focus the pill.
    let restoringFocus = false;
    function restoreFocus(action) {
      restoringFocus = true;
      try { action(); } finally { restoringFocus = false; }
    }

    function McpModal({ onClose, sessionId, t, useSessions }) {
      const dialogRef = React.useRef(null);
      React.useLayoutEffect(() => {
        const dialog = dialogRef.current;
        dialog.showModal();
        return () => restoreFocus(() => dialog.close());
      }, []);

      return h('dialog', {
        ref: dialogRef, 'aria-label': t('modal.title'),
        onCancel: (e) => { e.preventDefault(); onClose(); },
        onKeyDown: (e) => { if (e.key === 'Escape') e.stopPropagation(); },
        onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
        style: {
          pointerEvents: 'auto', margin: 'auto', padding: 0, overflow: 'hidden',
          width: 'min(860px, 94vw)', height: 'min(82vh, 860px)',
          background: C.bg1, color: C.text, borderRadius: 12, border: '1px solid ' + C.border2,
        },
      },
        h('style', null, dialogCss),
        h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
          h('div', {
            style: {
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
              padding: '12px 16px', borderBottom: '1px solid ' + C.border,
            },
          },
            h('div', { style: { fontSize: 14, fontWeight: 700 } }, t('modal.title')),
            h('button', {
              type: 'button', onClick: onClose,
              'aria-label': t('close'), title: t('close'),
              style: { ...btnStyle(C), padding: '3px 10px' },
            }, '✕'),
          ),
          h(StatusBody, { key: typeof useSessions, propsSessionId: sessionId, t, useSessions }),
        ),
      );
    }

    const headerId = (sessionId) => NS + '-header-' + sessionId;

    function ServerIcon({ size, color }) {
      return h('svg', {
        'aria-hidden': true, width: size, height: size, viewBox: '0 0 16 16',
        fill: 'none', stroke: color || 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('rect', { x: 1.5, y: 2, width: 13, height: 5, rx: 1.5 }),
        h('rect', { x: 1.5, y: 9, width: 13, height: 5, rx: 1.5 }),
        h('path', { d: 'M4 4.5h1m-1 7h1' }),
      );
    }

    function FolderIcon({ size, color }) {
      return h('svg', {
        'aria-hidden': true, width: size, height: size, viewBox: '0 0 16 16',
        fill: 'none', stroke: color, strokeWidth: 1.3, strokeLinejoin: 'round',
      }, h('path', { d: 'M1.5 4a1.5 1.5 0 0 1 1.5-1.5h3l1.8 2H13A1.5 1.5 0 0 1 14.5 6v6a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 12Z' }));
    }

    // Mount the document layer only while the preview is visible. No additional data subscription.
    function StatusSummary({ anchor, scopes, t, open, dismiss, useDocumentPortal, useDocumentViewport }) {
      const Portal = useDocumentPortal();
      const { width, height } = useDocumentViewport();
      const layer = React.useRef(null);
      const keys = React.useMemo(createSummaryKeys, []);
      React.useLayoutEffect(() => {
        const rect = anchor.current.getBoundingClientRect();
        const node = layer.current;
        node.style.maxHeight = summaryMaxHeight(rect, height) + 'px';
        const box = node.getBoundingClientRect();
        const pos = placeSummary(rect, box.width, box.height, width, height);
        node.style.left = pos.left + 'px';
        node.style.top = pos.top + 'px';
      });
      React.useLayoutEffect(() => {
        const doc = anchor.current.ownerDocument;
        const onScroll = e => { if (e.target.contains?.(anchor.current)) dismiss(); };
        const unsubscribe = subscribeDialog(dismiss);
        const events = ['compositionstart', 'compositionend', 'keyup'];
        for (const type of events) doc.addEventListener(type, keys[type], true);
        doc.addEventListener('scroll', onScroll, true);
        doc.defaultView.addEventListener('blur', dismiss);
        return () => {
          unsubscribe();
          for (const type of events) doc.removeEventListener(type, keys[type], true);
          doc.removeEventListener('scroll', onScroll, true);
          doc.defaultView.removeEventListener('blur', dismiss);
        };
      }, [anchor, dismiss, keys]);

      const note = { display: 'block', paddingInlineStart: 21, color: C.muted, marginTop: 2 };
      return h(Portal, {
        onKeyDownCapture: e => {
          if (!keys.dismisses(e)) return;
          e.preventDefault();
          e.stopPropagation();
          dismiss();
        },
      },
        // Padding, not margin: the pointer can cross the gap without leaving the preview.
        h('span', { ref: layer, style: {
          position: 'fixed', zIndex: 1000, pointerEvents: 'auto',
          display: 'flex', flexDirection: 'column', boxSizing: 'border-box', paddingBlock: 6,
          width: Math.max(0, Math.min(248, width - 16)),
        } },
          h('button', {
            type: 'button', tabIndex: -1, onClick: open, onMouseDown: e => e.preventDefault(),
            style: {
              display: 'block', width: '100%', boxSizing: 'border-box', minHeight: 0,
              overflowY: 'auto', overflowWrap: 'anywhere', whiteSpace: 'normal', textAlign: 'start',
              padding: '10px 12px', borderRadius: 10, border: '1px solid ' + C.border2, cursor: 'pointer',
              background: C.bg1, color: C.text, boxShadow: '0 4px 16px ' + C.border2,
              fontFamily: 'inherit', fontSize: 12, lineHeight: '17px', fontVariantNumeric: 'tabular-nums',
            },
          },
            h('span', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontWeight: 600 } },
              t('section.title'),
              h('span', { style: { color: C.brand, fontWeight: 500 } }, t('button.details') + ' ›'),
            ),
            scopes.map(({ Icon, color, label, value, servers, detail, warning }) => h('span', {
              key: label, style: { display: 'block', marginTop: 8, paddingTop: 7, borderTop: '1px solid ' + C.border },
            },
              h('span', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
                h(Icon, { size: 14, color }), label, h('strong', { style: { marginInlineStart: 'auto' } }, value),
              ),
              servers?.length ? h('span', { style: { ...note, display: '-webkit-box', WebkitBoxOrient: 'vertical',
                WebkitLineClamp: 2, overflow: 'hidden' } }, servers.map(s => s.name).join(' · ')) : null,
              detail ? h('span', { style: note }, detail) : null,
              warning ? h('span', { style: { ...note, color: C.text } }, warning) : null,
            )),
          ),
        ),
      );
    }

    function HeaderButton({ sessionId, t = fallbackT, useDocumentPortal, useDocumentViewport }) {
      const { data, error } = useMcpStatus(sessionId, 5000);
      const host = useHostConnections();
      const counts = summarize(data, host);
      const values = connectionValues(counts, host, error);
      const preview = data?.sessions[0]?.preview;
      const warning = projectWarning(data, error, t);
      const scopes = [];
      if (host) scopes.push({
        Icon: ServerIcon, label: t('scope.dsh'), value: values.dsh, servers: host.servers,
        color: host.error ? C.warn : counts.dsh ? C.ok : C.idle,
        detail: host.loading && t('scope.dshLoading'), warning: host.error && t('scope.dshError'),
      });
      const info = [];
      if (!host) info.push(t('scope.projectOnly'));
      if (!data && !error) info.push(t('loading'));
      if (preview) info.push(t('summary.preview'));
      if (counts.sleeping) info.push(t('filter.sleeping') + ' ' + counts.sleeping);
      if (counts.abnormal) info.push(t('filter.abnormal') + ' ' + counts.abnormal);
      if (data && !preview) info.push(t('summary.loaded') + ' ' + counts.loaded + ' / ' + counts.tools);
      if (counts.retained) info.push(t('summary.asleep') + ' ' + counts.retained);
      scopes.push({
        Icon: FolderIcon, label: t('summary.projectConnected'), value: values.project, detail: info.join(' · '),
        color: warning || counts.abnormal ? C.warn : counts.project ? C.ok : counts.sleeping ? C.brand : C.idle,
        warning,
      });
      const description = [t('section.title'), ...scopes.flatMap(s => [s.label + ' ' + s.value, s.detail, s.warning]),
        t('button.details')].filter(Boolean).join(' · ');

      const anchor = React.useRef(null);
      const [visible, setVisible] = React.useState(false);
      const dismiss = React.useCallback(() => setVisible(false), []);
      React.useLayoutEffect(dismiss, [sessionId, dismiss]);
      const show = () => { if (dialogSession === null && !restoringFocus) setVisible(true); };
      const open = () => {
        restoreFocus(() => anchor.current.focus({ preventScroll: true }));
        setDialogSession(sessionId);
      };

      // Portal events share this React ancestor with the trigger, but not its click handler.
      return h('span', {
        style: { display: 'inline-flex' },
        onPointerEnter: e => { if (e.pointerType === 'mouse' && !e.buttons) show(); },
        onPointerLeave: dismiss,
      },
        h('button', {
          ref: anchor, id: headerId(sessionId), type: 'button', 'aria-label': description, 'aria-haspopup': 'dialog',
          onClick: open, onBlur: dismiss,
          onFocus: e => { if (e.currentTarget.matches(':focus-visible')) show(); },
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, height: 24, padding: '0 5px',
            borderRadius: 999, border: '1px solid ' + (visible ? C.border2 : C.border), background: C.bg2,
            fontFamily: 'inherit', fontSize: 12, fontWeight: 500, fontVariantNumeric: 'tabular-nums',
            lineHeight: '14px', color: C.text, cursor: 'pointer', whiteSpace: 'nowrap',
          },
        }, scopes.map(({ Icon, color, label, value }, i) => h('span', {
          key: label, style: { display: 'inline-flex', alignItems: 'center', gap: 3,
            borderInlineStart: i ? '1px solid ' + C.border2 : undefined, paddingInlineStart: i ? 5 : 0 },
        }, h(Icon, { size: 13, color }), value))),
        visible ? h(StatusSummary, { anchor, scopes, t, open, dismiss, useDocumentPortal, useDocumentViewport }) : null,
      );
    }

    // The floating session panel unmounts when dismissed. Its row and the
    // header therefore open the same dialog outside the panel lifetime.
    let dialogSession = null;
    const dialogListeners = new Set();
    function subscribeDialog(listener) {
      dialogListeners.add(listener);
      return () => dialogListeners.delete(listener);
    }
    function setDialogSession(sessionId) {
      dialogSession = sessionId;
      for (const notify of dialogListeners) notify();
    }
    const closeDialog = () => setDialogSession(null);
    function DialogHost({ t, useSessions }) {
      const sessionId = React.useSyncExternalStore(subscribeDialog, () => dialogSession);
      return sessionId === null ? null
        : h(McpModal, { key: sessionId, onClose: closeDialog, sessionId, t: t || fallbackT, useSessions });
    }

    function EnvironmentRow({ sessionId, presentation, dismissOverlay, t = fallbackT }) {
      return h('div', { 'data-session-panel-row': '' },
        h('button', {
          type: 'button', 'data-row-part': 'body', 'aria-haspopup': 'dialog',
          onClick: e => {
            // A docked row survives the dialog; an overlay row disappears.
            const origin = presentation === 'overlay'
              ? e.currentTarget.ownerDocument.getElementById(headerId(sessionId)) : e.currentTarget;
            restoreFocus(() => origin?.focus({ preventScroll: true }));
            dismissOverlay();
            setDialogSession(sessionId);
          },
        },
          h('span', { 'data-row-part': 'icon', 'aria-hidden': true }, h(ServerIcon)),
          h('span', { 'data-row-part': 'content' }, t('section.title')),
        ),
      );
    }

    let fallbackT = (k) => zh[k] || k;

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          return ctx.locale.register(NS, {
            zh,
            'zh-CN': zh,
            en,
            'en-US': en,
          });
        }, 'magpie-project-mcp-ui:dicts');

        fallbackT = ctx.locale.bind(NS);
        hostConnections.mount(ctx);

        ctx.slots.inject('conversation.session.header.actions', () =>
          ctx.slots.register({
            name: 'conversation.session.header.actions',
            id: 'magpie-mcp-status',
            order: 20,
            locale: NS,
          }, HeaderButton),
        );

        ctx.slots.inject('conversation.session.panel.environment.row', () =>
          ctx.slots.register({
            name: 'conversation.session.panel.environment.row',
            id: 'magpie-mcp',
            order: 20,
            locale: NS,
          }, EnvironmentRow),
        );

        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({
            name: 'shell.overlay',
            id: 'magpie-mcp-dialog',
            locale: NS,
          }, DialogHost),
        );
      },
    };
  },
});
