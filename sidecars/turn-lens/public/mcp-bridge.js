(() => {
  const pending = new Map();
  let nextId = 0;
  let hostOrigin = '*';
  let hostCapabilities = {};
  let conversationId = '';
  let workspaceRoot = '';
  let initialTimeline;
  let stopped = false;
  const codex = window.turnLensHost === 'codex';
  const openPrompt = codex ? '用 VibeCraft 查看当前项目的 Git 改动' : '在右栏打开 VibeCraft 改动解释';

  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, hostOrigin);
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('宿主未响应，请刷新面板。'));
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      post({ id, method, params });
    });
  }

  window.addEventListener('message', ({ source, origin, data }) => {
    if (source !== window.parent || data?.jsonrpc !== '2.0' || (hostOrigin !== '*' && origin !== hostOrigin)) return;
    if (data.method === 'ui/resource-teardown') {
      stopped = true;
      post({ id: data.id, result: {} });
    } else if (data.method === 'ping') {
      post({ id: data.id, result: {} });
    } else if (data.method === 'ui/notifications/tool-result') {
      const timeline = data.params?._meta?.timeline;
      if (timeline?.conversationId) acceptTimeline(timeline);
    } else if (pending.has(data.id)) {
      if (origin && origin !== 'null') hostOrigin = origin;
      const { resolve, reject, timer } = pending.get(data.id);
      clearTimeout(timer);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    }
  });

  const ready = request('ui/initialize', {
    appInfo: { name: 'VibeCraft Turn Lens', version: '0.3.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26',
  }).then(({ hostCapabilities: capabilities, hostContext }) => {
    hostCapabilities = capabilities || {};
    if (hostContext?.theme === 'dark' || hostContext?.theme === 'light') {
      document.documentElement.style.colorScheme = hostContext.theme;
    }
    post({ method: 'ui/notifications/initialized', params: {} });
    if (codex && !conversationId && hostCapabilities.serverTools) {
      void request('tools/call', { name: 'refresh_workspace_review', arguments: {} })
        .then(result => {
          const timeline = result?._meta?.timeline;
          if (!conversationId && timeline?.conversationId) acceptTimeline(timeline);
        }).catch(() => {}); // Manual project selection stays available.
    }
  });
  void ready.catch(() => {});

  function acceptTimeline(timeline) {
    conversationId = timeline.conversationId;
    workspaceRoot = timeline.workspaceRoot || '';
    initialTimeline = timeline;
    window.dispatchEvent(new Event('vibecraft-timeline'));
  }

  window.turnLensMcp = {
    get conversationId() { return conversationId; },
    codex,
    async timeline(etag) {
      await ready;
      if (initialTimeline && (!etag || initialTimeline.etag !== etag)) {
        return initialTimeline;
      }
      if (initialTimeline && etag && initialTimeline.etag === etag) {
        initialTimeline = undefined;
      }
      if (stopped || !conversationId || !hostCapabilities.serverTools) return { unchanged: true };
      const result = await request('tools/call', {
        name: codex ? 'refresh_workspace_review' : 'refresh_turn_review',
        arguments: { ...(codex ? { workspaceRoot } : { conversationId }), ...(etag ? { etag } : {}) },
      });
      if (result.isError || !result._meta?.timeline) {
        throw new Error(result.content?.[0]?.text || '无法刷新改动解释。');
      }
      return result._meta.timeline;
    },
    async requestCurrentConversation() {
      await ready;
      if (!hostCapabilities.message) throw new Error(`请在当前会话中发送「${openPrompt}」。`);
      await request('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: openPrompt }],
      });
    },
    async auditWorkspace(mode, text) {
      await ready;
      if (!workspaceRoot || !hostCapabilities.serverTools) throw new Error('请先加载项目，并确认 Codex 已启用 VibeCraft 工具。');
      async function audit(name, args) {
        const result = await request('tools/call', { name, arguments: args });
        if (result.isError || !result._meta?.audit) throw new Error(result.content?.[0]?.text || '无法取得审查结果。');
        return result._meta.audit;
      }
      let job = await audit('start_workspace_audit', { workspaceRoot, mode, text });
      while (job.busy && !stopped) {
        await new Promise(resolve => setTimeout(resolve, 2500));
        if (stopped) return '';
        job = await audit('get_workspace_audit', { id: job.id });
      }
      return job.report || '';
    },
    async loadWorkspace(path) {
      await ready;
      const result = await request('tools/call', {
        name: 'refresh_workspace_review',
        arguments: { workspaceRoot: path },
      });
      if (result.isError || !result._meta?.timeline) {
        throw new Error(result.content?.[0]?.text || '无法读取当前项目。');
      }
      acceptTimeline(result._meta.timeline);
    },
  };
})();
