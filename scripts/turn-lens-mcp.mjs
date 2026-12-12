import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runCodexWorkspaceAudit } from './codex-workspace-audit.mjs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { createTurnLensHandlers } from '../sidecars/turn-lens/main.mjs';

const codex = process.argv.includes('--codex');
const uri = codex ? 'ui://vibecraft/codex-review.html' : 'ui://vibecraft/turn-lens.html';
const mimeType = 'text/html;profile=mcp-app';
const openTool = 'show_turn_review';
const refreshTool = 'refresh_turn_review';
const inputSchema = {
  type: 'object',
  properties: { conversationId: { type: 'string', description: 'Current Antigravity conversation UUID' } },
  additionalProperties: false,
};
const tools = [
  {
    name: openTool,
    title: 'VibeCraft 改动解释',
    description: 'Open the VibeCraft code change review in the Antigravity side panel for the current conversation. Use the conversationId supplied by the VibeCraft hook.',
    inputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: uri, visibility: ['model'] },
      'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'VibeCraft 改动解释' }] },
    },
  },
  {
    name: refreshTool,
    description: 'Refresh the displayed VibeCraft timeline.',
    inputSchema: {
      ...inputSchema,
      properties: { ...inputSchema.properties, etag: { type: 'string' } },
      required: ['conversationId'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
];
const workspaceSchema = {
  type: 'object',
  properties: { workspaceRoot: { type: 'string', description: 'Absolute path of the current local Git workspace' } },
  additionalProperties: false,
};
const startReview = 'start_workspace_audit';
const pollReview = 'get_workspace_audit';
const auditJobs = new Map();

function auditResult(name, args) {
  const now = Date.now();
  for (const [id, job] of auditJobs) {
    if (job.expiresAt <= now) auditJobs.delete(id);
  }
  const result = (audit, text, isError = false) => ({
    isError, content: [{ type: 'text', text }], _meta: { audit },
  });
  if (name === pollReview) {
    const job = auditJobs.get(args.id);
    return job
      ? result({ id: job.id, busy: job.busy, report: job.report }, '工作区审查状态。')
      : result(null, '这次审查记录已过期或插件已重启。', true);
  }
  if (typeof args.workspaceRoot !== 'string' || !['all', 'file', 'business'].includes(args.mode)
      || (args.text !== undefined && (typeof args.text !== 'string' || args.text.length > 2000))) {
    return result(null, '请选择审查范围，并提供有效的项目目录。', true);
  }
  const active = [...auditJobs.values()].find(job => job.root === args.workspaceRoot && job.busy);
  if (active) return result(null, '该项目已有一项审查正在进行。', true);
  if (auditJobs.size >= 32) return result(null, '审查记录已满，请稍后再试。', true);
  const job = { id: randomUUID(), root: args.workspaceRoot, busy: true, expiresAt: now + 15 * 60_000 };
  auditJobs.set(job.id, job);
  void runCodexWorkspaceAudit(args.workspaceRoot, args).then(
    report => { job.report = report; },
    error => { job.report = error.message; },
  ).finally(() => { job.busy = false; });
  return result({ id: job.id, busy: true }, '已开始审查。');
}

const codexTools = [
  {
    name: 'show_workspace_review',
    title: 'VibeCraft 改动解释',
    description: 'Review the current Git workspace changes in VibeCraft. Use the absolute path of the current Codex project.',
    inputSchema: workspaceSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: uri },
      'openai/ui': { entrypoints: [{ type: 'thread' }] },
    },
  },
  {
    name: 'refresh_workspace_review',
    description: 'Refresh the displayed Git workspace change review.',
    inputSchema: {
      ...workspaceSchema,
      properties: { ...workspaceSchema.properties, etag: { type: 'string' } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: startReview,
    description: 'Start a read-only workspace audit from the VibeCraft panel.',
    inputSchema: {
      ...workspaceSchema,
      properties: {
        ...workspaceSchema.properties,
        mode: { type: 'string', enum: ['all', 'file', 'business'] },
        text: { type: 'string', maxLength: 2000 },
      },
      required: ['workspaceRoot', 'mode'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
  {
    name: pollReview,
    description: 'Read the result of a workspace audit started from the VibeCraft panel.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: uri, visibility: ['app'] } },
  },
];
const resource = { uri, name: 'VibeCraft 改动解释', mimeType };
const { api, asset } = createTurnLensHandlers();

async function readPanel() {
  const [html, css, app, logo, bridge] = await Promise.all([
    asset('/'), asset('/styles.css'), asset('/app.js'), asset('/logo.svg'),
    readFile(new URL('../sidecars/turn-lens/public/mcp-bridge.js', import.meta.url), 'utf8'),
  ]);
  if ([html, css, app, logo].some(file => file.status !== 200)) throw new Error('Turn Lens assets unavailable');
  return html.body
    .replace('<script src="/preload.js"></script>', () => `<script>${codex ? "window.turnLensHost = 'codex';" : ''}${bridge}</script>`)
    .replace('<link rel="stylesheet" href="/styles.css">', () => `<style>${css.body}</style>`)
    .replace('src="/logo.svg"', () => `src="data:image/svg+xml;base64,${Buffer.from(logo.body).toString('base64')}"`)
    .replace('<script src="/app.js"></script>', () => `<script>${app.body}</script>`);
}

// A thread entrypoint opens with {}. Only use an unambiguous host-provided root.
let supportsRoots = false;
let rootsRequestId;
let hostWorkspace;

function requestRoots() {
  hostWorkspace = undefined;
  rootsRequestId = randomUUID();
  const request = { jsonrpc: '2.0', id: rootsRequestId, method: 'roots/list' };
  process.stdout.write(JSON.stringify(request) + '\n');
}

async function workspaceResult(args) {
  const workspace = args.workspaceRoot || hostWorkspace || process.env.VIBECRAFT_CODEX_WORKSPACE;
  const content = text => [{ type: 'text', text }];
  if (!workspace) return { content: content('请加载当前 Codex 项目的 Git 改动。') };
  try {
    const timeline = await loadCodexWorkspaceReview(workspace, args.etag);
    const turn = timeline.turns?.[0];
    const text = timeline.unchanged ? '工作区改动已是最新。' : turn
      ? `VibeCraft 工作区审查包含 ${turn.files.length} 个文件（+${turn.totalAdded} / -${turn.totalRemoved}）。`
      : '当前 Git 工作区没有待提交改动。';
    return { content: content(text), _meta: { timeline } };
  } catch (error) {
    return { isError: true, content: content(error.cmd ? '读取 Git 工作区改动失败。' : error.message) };
  }
}

async function reviewResult(name, args) {
  const conversationId = args.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const content = text => [{ type: 'text', text }];
  if ((conversationId || name === refreshTool) && !isValidConversationId(conversationId)) {
    return { isError: true, content: content('需要有效的当前会话 ID。') };
  }
  if (!conversationId) {
    return { content: content('请在当前会话中发送「在右栏打开 VibeCraft 改动解释」。') };
  }
  const response = await api('/api/timeline', { conversationId, etag: args.etag });
  if (response.status !== 200) {
    return { isError: true, content: content('无法读取本会话的改动记录。') };
  }
  const { unchanged, etag, turns = [], latestEditedTurnKey } = response.body;
  const editedTurns = turns.filter(turn => turn.files?.length);
  const latest = editedTurns.at(-1);
  const text = unchanged ? '改动记录已是最新。' : latest
    ? `VibeCraft 第 ${latest.turnIndex} 轮跟踪了 ${latest.files.length} 个文件（+${latest.totalAdded} / -${latest.totalRemoved}）。`
    : '本会话暂无代码改动。';
  return {
    content: content(text),
    _meta: { timeline: { conversationId, unchanged, etag, turns: editedTurns, latestEditedTurnKey } },
  };
}

const protocolVersions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

async function handle({ method, params = {} }) {
  switch (method) {
    case 'initialize':
      supportsRoots = codex && Boolean(params.capabilities?.roots);
      return {
        protocolVersion: protocolVersions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'vibecraft-turn-lens', version: '0.3.0' },
      };
    case 'ping': return {};
    case 'tools/list': return { tools: codex ? codexTools : tools };
    case 'tools/call':
      if (codex && [startReview, pollReview].includes(params.name)) return auditResult(params.name, params.arguments ?? {});
      if (codex && codexTools.some(tool => tool.name === params.name)) {
        return workspaceResult(params.arguments ?? {});
      }
      if (!codex && (params.name === openTool || params.name === refreshTool)) {
        return reviewResult(params.name, params.arguments ?? {});
      }
      throw Object.assign(new Error('Unknown tool'), { code: -32602 });
    case 'resources/list': return { resources: [resource] };
    case 'resources/read':
      if (params.uri === uri) {
        const panel = { uri, mimeType, text: await readPanel() };
        if (codex) {
          panel._meta = {
            'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['fullscreen'] },
          };
        }
        return { contents: [panel] };
      }
      throw Object.assign(new Error('Unknown resource'), { code: -32002 });
    default: throw Object.assign(new Error('Method not found'), { code: -32601 });
  }
}

for await (const line of input) {
  if (!line.trim()) continue;
  let request;
  let response;
  try {
    request = JSON.parse(line);
    if (rootsRequestId && request?.id === rootsRequestId && !request.method) {
      const roots = request.result?.roots;
      if (roots?.length === 1 && roots[0]?.uri?.startsWith('file:')) {
        try { hostWorkspace = fileURLToPath(roots[0].uri); } catch { hostWorkspace = undefined; }
      }
      continue;
    }
    if (supportsRoots && ['notifications/initialized', 'notifications/roots/list_changed'].includes(request?.method)) {
      requestRoots();
      continue;
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      throw Object.assign(new Error('Invalid request'), { code: -32600 });
    }
    if (request.id === undefined) continue;
    response = { result: await handle(request) };
  } catch (error) {
    const code = Number.isInteger(error.code) ? error.code : (request ? -32603 : -32700);
    response = { error: { code, message: Number.isInteger(error.code) ? error.message : 'Request failed' } };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request?.id ?? null, ...response })}\n`);
}
