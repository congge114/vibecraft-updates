(() => {
  const pending = new Map();
  let nextId = 0;
  let hostOrigin = '*';
  let hostCapabilities = {};
  let conversationId = '';
  let initialTimeline;
  let stopped = false;

  const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, hostOrigin);
  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Antigravity 未响应，请刷新面板。'));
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
      if (timeline?.conversationId) {
        conversationId = timeline.conversationId;
        initialTimeline = timeline;
        window.dispatchEvent(new Event('vibecraft-timeline'));
      }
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
    appInfo: { name: 'VibeCraft Turn Lens', version: '0.2.0' },
    appCapabilities: {},
    protocolVersion: '2026-01-26',
  }).then(({ hostCapabilities: capabilities, hostContext }) => {
    hostCapabilities = capabilities || {};
    if (hostContext?.theme === 'dark' || hostContext?.theme === 'light') {
      document.documentElement.style.colorScheme = hostContext.theme;
    }
    post({ method: 'ui/notifications/initialized', params: {} });
  });
  void ready.catch(() => {});

  window.turnLensMcp = {
    get conversationId() { return conversationId; },
    async timeline(etag) {
      await ready;
      if (initialTimeline) {
        const result = initialTimeline;
        initialTimeline = undefined;
        return result;
      }
      if (stopped || !conversationId || !hostCapabilities.serverTools) return { unchanged: true };
      const result = await request('tools/call', {
        name: 'refresh_turn_review',
        arguments: { conversationId, ...(etag ? { etag } : {}) },
      });
      if (result.isError || !result._meta?.timeline) {
        throw new Error(result.content?.[0]?.text || '无法刷新改动解释。');
      }
      return result._meta.timeline;
    },
    async requestCurrentConversation() {
      await ready;
      if (!hostCapabilities.message) throw new Error('请在当前会话中发送「在右栏打开 VibeCraft 改动解释」。');
      await request('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: '在右栏打开 VibeCraft 改动解释' }],
      });
    },
  };
})();
