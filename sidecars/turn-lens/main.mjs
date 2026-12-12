import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeTurnEditSignature, isValidConversationId, PLUGIN_ROOT, uriToFsPath } from '../../lib/paths.mjs';
import { createSettingsStore } from '../../lib/settings.mjs';
import { loadConversationTimeline, saveTurnReview } from '../../lib/review-store.mjs';
import { buildLocalFallbackReview, requestByokReview } from '../../lib/ai-reviewer.mjs';
import { syncTurnReviewArtifact } from '../../lib/review-presenter.mjs';

const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'none'; child-src 'none'";

const ASSETS = new Map([
  ['/', ['./public/index.html', 'text/html; charset=utf-8', true]],
  ['/styles.css', ['./public/styles.css', 'text/css; charset=utf-8', false]],
  ['/app.js', ['./public/app.js', 'application/javascript; charset=utf-8', false]],
  ['/logo.svg', ['../../assets/logo.svg', 'image/svg+xml', false]],
]);

const API_ROUTES = new Map([
  ['/api/health', 'GET'],
  ['/api/timeline', 'GET'],
  ['/api/settings', 'GET'],
  ['/api/settings/update', 'POST'],
  ['/api/review', 'POST'],
]);

const STANDALONE_PRELOAD = `window.sidecar = {
  conversationId: new URLSearchParams(window.location.search).get('conversationId') || '',
  standalone: true,
  fetch: window.fetch.bind(window),
  getWorkspaceUris: async () => {
    const w = new URLSearchParams(window.location.search).get('workspace');
    return w ? [w] : [];
  },
  onWorkspaceChange: () => () => {},
  agent: null,
  ui: null
};`;

function errorResult(status, code, message) {
  return { status, body: { error: message, code } };
}

function fromError(error) {
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 600) {
    return errorResult(error.status, error.code ?? 'REQUEST_FAILED', error.message);
  }
  return errorResult(500, 'INTERNAL_ERROR', error?.message || 'Internal server error.');
}

function resolveWorkspaceRoot(data = {}) {
  const candidate = data.workspace || data.workspaceRoot || '';
  return candidate ? uriToFsPath(candidate) : '';
}

export function createTurnLensHandlers({
  env = process.env,
  standalone = false,
  settingsStore = createSettingsStore({ env }),
  getDefaultConversationId = () => env.ANTIGRAVITY_CONVERSATION_ID || '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const version = env.VIBECRAFT_VERSION || '0.3.0';
  const inflightReviews = new Map();

  const handlers = {
    '/api/health': async () => ({ ok: true, version, standalone }),

    '/api/settings': async () => ({
      settings: settingsStore.getPublic(),
      version,
      pluginRoot: PLUGIN_ROOT,
      standalone,
    }),

    '/api/settings/update': async (data) => ({
      settings: settingsStore.update(data),
    }),

    '/api/timeline': async (data) => {
      const conversationId = String(data.conversationId || getDefaultConversationId() || '').trim();
      const workspaceRoot = resolveWorkspaceRoot(data);
      const settings = settingsStore.getPublic();
      if (!conversationId) {
        return {
          conversationId: '',
          workspaceRoot,
          turns: [],
          latestTurnKey: '',
          latestEditedTurnKey: '',
          etag: 'empty',
          settings,
          pluginRoot: PLUGIN_ROOT,
          version,
        };
      }
      if (!isValidConversationId(conversationId)) {
        throw Object.assign(new Error('Invalid conversationId format.'), { status: 400, code: 'INVALID_CONVERSATION_ID' });
      }

      const timeline = loadConversationTimeline({ conversationId, workspaceRoot, env });
      const etag = `${timeline.etag}:${settings.reviewMode}:${settings.byokReady ? 1 : 0}`;
      if (data.etag && data.etag === etag) {
        return { conversationId, unchanged: true, etag };
      }

      const turns = timeline.turns.map((turn) => ({
        ...turn,
        files: Array.isArray(turn.files) ? turn.files.map(({ snippets: _snippets, ...file }) => file) : [],
        fallbackReview: turn.review ? null : buildLocalFallbackReview(turn),
      }));

      return {
        conversationId,
        workspaceRoot: timeline.workspaceRoot || workspaceRoot,
        turns,
        latestTurnKey: timeline.latestTurnKey,
        latestEditedTurnKey: timeline.latestEditedTurnKey || '',
        etag,
        settings,
        pluginRoot: PLUGIN_ROOT,
        version,
      };
    },

    '/api/review': async (data) => {
      const conversationId = String(data.conversationId || getDefaultConversationId() || '').trim();
      if (!isValidConversationId(conversationId)) {
        throw Object.assign(new Error('Invalid conversationId.'), { status: 400, code: 'INVALID_CONVERSATION_ID' });
      }
      const workspaceRoot = resolveWorkspaceRoot(data);
      const timeline = loadConversationTimeline({ conversationId, workspaceRoot, env });
      const explicitKey = typeof data.turnKey === 'string' ? data.turnKey.trim() : '';
      const turn = explicitKey
        ? timeline.turns.find((t) => t.turnKey === explicitKey) || null
        : timeline.turns.find((t) => t.turnKey === timeline.latestTurnKey) || timeline.turns.at(-1) || null;
      if (!turn) {
        throw Object.assign(
          new Error(explicitKey ? `未找到指定轮次：${explicitKey}` : '未找到可审查的对话轮次。'),
          { status: 404, code: 'TURN_NOT_FOUND' }
        );
      }

      const isAuto = data.auto === true;
      if (isAuto && !turn.finalizedAt) {
        throw Object.assign(new Error('当前轮次尚未结束，跳过自动静默审查。'), { status: 409, code: 'TURN_NOT_FINALIZED' });
      }
      if (isAuto && turn.editConfidence === 'unconfirmed') {
        throw Object.assign(new Error('历史未确认改动不参与自动静默审查。'), { status: 409, code: 'UNCONFIRMED_TURN' });
      }

      const expectedEditSignature = typeof data.expectedEditSignature === 'string' && data.expectedEditSignature
        ? data.expectedEditSignature
        : computeTurnEditSignature(turn);

      const inflightKey = `${conversationId}:${turn.turnKey}`;
      if (inflightReviews.has(inflightKey)) {
        const review = await inflightReviews.get(inflightKey);
        return { turnKey: turn.turnKey, review };
      }

      const task = (async () => {
        const settings = settingsStore.get();
        const generated = await requestByokReview({ turn, settings, fetchImpl });
        const saved = saveTurnReview({
          conversationId,
          turnKey: turn.turnKey,
          review: generated,
          source: 'byok',
          expectedEditSignature: isAuto ? expectedEditSignature : undefined,
          env,
        });
        if (settings.syncArtifactCard) {
          try {
            const updated = loadConversationTimeline({ conversationId, workspaceRoot, env, onlyLatest: true });
            const richTurn = updated.turns.find((t) => t.turnKey === turn.turnKey);
            // Only overwrite the active Artifact if this review belongs to the latest turn.
            if (richTurn && richTurn.turnKey === updated.latestTurnKey) {
              syncTurnReviewArtifact({ conversationId, turn: richTurn, allTurns: updated.turns, env });
            }
          } catch {
            // Do not fail a saved BYOK review if Artifact sync cannot write.
          }
        }
        return saved;
      })();

      inflightReviews.set(inflightKey, task);
      try {
        const review = await task;
        return { turnKey: turn.turnKey, review };
      } finally {
        inflightReviews.delete(inflightKey);
      }
    },
  };

  async function api(path, data = {}) {
    try {
      const fn = handlers[path];
      if (!fn) return errorResult(404, 'NOT_FOUND', 'Unknown API endpoint.');
      return { status: 200, body: await fn(data) };
    } catch (error) {
      return fromError(error);
    }
  }

  async function asset(path) {
    const entry = ASSETS.get(path);
    if (!entry) return errorResult(404, 'NOT_FOUND', 'Asset not found.');
    const [relativePath, contentType, isHtml] = entry;
    const headers = isHtml ? { 'Content-Security-Policy': CSP } : {};
    try {
      return {
        status: 200,
        body: await readFile(new URL(relativePath, import.meta.url), 'utf8'),
        contentType,
        headers,
      };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { ...errorResult(404, 'NOT_FOUND', 'Asset not found.'), headers };
      }
      return { ...fromError(error), headers };
    }
  }

  return { api, asset };
}

function writeHttpResult(res, { status, body, contentType = 'application/json; charset=utf-8', headers }) {
  res.writeHead(status, { 'Content-Type': contentType, ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

async function readPostJson(req) {
  if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
    return errorResult(403, 'FORBIDDEN', 'Cross-origin POST is forbidden.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) {
      return errorResult(413, 'PAYLOAD_TOO_LARGE', 'Request payload is too large.');
    }
    chunks.push(chunk);
  }
  try {
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const data = raw ? JSON.parse(raw) : {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError();
    return { data };
  } catch {
    return errorResult(400, 'INVALID_JSON', 'Expected a JSON object body.');
  }
}

export async function startStandaloneServer(options = {}) {
  const { env = process.env, port = Number(env.VIBECRAFT_PORT || 4418), codexWorkspace } = options;
  const handlers = createTurnLensHandlers({ ...options, standalone: true });
  const loadWorkspace = codexWorkspace ? (await import('../../lib/codex-workspace-review.mjs')).loadCodexWorkspaceReview : null;
  const workspace = loadWorkspace ? await loadWorkspace(codexWorkspace) : null;
  const token = workspace ? randomUUID() : '';
  const runAudit = workspace ? (await import('../../scripts/codex-workspace-audit.mjs')).runCodexWorkspaceAudit : null;
  let auditing = false;
  const preload = workspace ? `window.turnLensMcp = {
    codex: true,
    conversationId: ${JSON.stringify(workspace.conversationId)},
    async timeline(etag) {
      const response = await fetch('/api/timeline?' + new URLSearchParams({ etag }), {
        headers: { 'X-VibeCraft-Token': location.hash.slice(1) },
      });
      if (!response.ok) throw new Error('无法读取项目改动。');
      return response.json();
    },
    async auditWorkspace(mode, text) {
      const response = await fetch('/api/workspace-audit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VibeCraft-Token': location.hash.slice(1) },
        body: JSON.stringify({ mode, text }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.message || result.error?.message || '无法完成代码审查。');
      return result.report;
    }
  };` : STANDALONE_PRELOAD;
  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host && !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(req.headers.host)) {
        writeHttpResult(res, errorResult(403, 'FORBIDDEN', 'Loopback access only.'));
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const path = url.pathname;
      if (workspace && ['/api/timeline', '/api/workspace-audit'].includes(path) && req.headers['x-vibecraft-token'] !== token) {
        writeHttpResult(res, errorResult(403, 'FORBIDDEN', '请从 VibeCraft 预览链接打开面板。'));
        return;
      }
      if (workspace && path === '/api/workspace-audit' && req.method === 'POST') {
        const parsed = await readPostJson(req);
        if (!parsed.data) writeHttpResult(res, parsed);
        else if (auditing) writeHttpResult(res, errorResult(409, 'BUSY', '项目审查正在进行。'));
        else {
          auditing = true;
          try {
            const report = await runAudit(workspace.workspaceRoot, parsed.data);
            writeHttpResult(res, { status: 200, body: { report } });
          } finally {
            auditing = false;
          }
        }
        return;
      }
      const expectedMethod = API_ROUTES.get(path) ?? (ASSETS.has(path) || path === '/preload.js' ? 'GET' : null);

      let result;
      if (!expectedMethod || (workspace && API_ROUTES.has(path) && path !== '/api/timeline')) {
        result = errorResult(404, 'NOT_FOUND', 'Route not found.');
      } else if (req.method !== expectedMethod) {
        result = { ...errorResult(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.'), headers: { Allow: expectedMethod } };
      } else if (path === '/preload.js') {
        result = { status: 200, body: preload, contentType: 'application/javascript; charset=utf-8' };
      } else if (ASSETS.has(path)) {
        result = await handlers.asset(path);
      } else if (expectedMethod === 'POST') {
        const parsed = await readPostJson(req);
        result = parsed.data ? await handlers.api(path, parsed.data) : parsed;
      } else if (workspace) {
        result = { status: 200, body: await loadWorkspace(workspace.workspaceRoot, url.searchParams.get('etag')) };
      } else {
        result = await handlers.api(path, Object.fromEntries(url.searchParams));
      }
      writeHttpResult(res, result);
    } catch (error) {
      writeHttpResult(res, fromError(error));
    }
  });

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolvePromise();
    });
  });
  if (workspace) server.previewUrl = `http://127.0.0.1:${server.address().port}/#${token}`;
  return server;
}

async function startSidecar() {
  const { SidecarApp, Response = globalThis.Response } = await import('sidecar_sdk');
  const app = new SidecarApp();
  const handlers = createTurnLensHandlers({
    getDefaultConversationId: () => app.config.conversationId || '',
  });

  const toResponse = ({ body, status, contentType = 'application/json; charset=utf-8', headers }) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      contentType,
      status,
      headers,
    });

  for (const [path, [, , isHtml]] of ASSETS) {
    const serve = async () => toResponse(await handlers.asset(path));
    if (isHtml) {
      app.page(path, serve);
    } else {
      app.api(path, serve, 'GET');
    }
  }

  for (const [path, method] of API_ROUTES) {
    app.api(path, async (data) => {
      const result = await handlers.api(path, data);
      return result.status === 200 ? result.body : toResponse(result);
    }, method);
  }

  console.log(`[vibecraft/turn-lens] starting sidecar (node ${process.version})`);
  await app.run();

  // Auto-exit cleanly when plugin files are updated on disk so Antigravity's restart_policy respawns the new code.
  const selfPath = fileURLToPath(import.meta.url);
  const bootMtime = (() => {
    try { return statSync(selfPath).mtimeMs; } catch { return 0; }
  })();
  if (bootMtime) {
    const watcher = setInterval(async () => {
      try {
        if (statSync(selfPath).mtimeMs !== bootMtime) {
          clearInterval(watcher);
          console.log('[vibecraft/turn-lens] detected plugin update on disk, restarting sidecar...');
          await app.close();
          process.exit(0);
        }
      } catch {}
    }, 4000);
    watcher.unref?.();
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    try { return realpathSync(p); } catch { return p; }
  };
  return norm(fileURLToPath(import.meta.url)) === norm(fileURLToPath(pathToFileURL(process.argv[1])));
}

if (isDirectRun()) {
  const { ANTIGRAVITY_SIDECAR_WEB_PORT, ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN } = process.env;
  if (!process.argv.includes('--standalone') &&
      ANTIGRAVITY_SIDECAR_WEB_PORT && ANTIGRAVITY_LS_ADDRESS && ANTIGRAVITY_CSRF_TOKEN) {
    await startSidecar();
  } else {
    const server = await startStandaloneServer();
    console.log(`[vibecraft/turn-lens] standalone preview at http://127.0.0.1:${server.address().port}`);
  }
}
