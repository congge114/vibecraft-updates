import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { buildLocalFallbackReview } from '../lib/ai-reviewer.mjs';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadConversationTimeline } from '../lib/review-store.mjs';
import { reviewWorkspace } from './overview-review.mjs';
import { buildOverviewExpression } from './overview-card.js';
import { createOverviewUpdater } from './overview-updates.mjs';

function defaultPortFile() {
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'DevToolsActivePort');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity', 'DevToolsActivePort');
}

const portFile = process.env.ANTIGRAVITY_CDP_PORT_FILE || defaultPortFile();
const once = process.argv.includes('--once');
const clear = process.argv.includes('--clear');
const score = (value) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : '—';
const updater = createOverviewUpdater({ mode: 'agy' });

const workspaceReviews = new Map();
const selectedTurns = new Map();
const MAX_TRACKED_CONVERSATIONS = 64;

function setBounded(map, key, value) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_TRACKED_CONVERSATIONS) map.delete(map.keys().next().value);
  map.set(key, value);
}

async function handleReview(id, request, signal) {
  if (workspaceReviews.get(id)?.busy) return;
  const state = { busy: true, message: '', mode: request.mode, startedAt: Date.now() };
  setBounded(workspaceReviews, id, state);
  try {
    const timeline = loadConversationTimeline({ conversationId: id, onlyLatest: true });
    state.message = await reviewWorkspace(timeline.workspaceRoot, request, undefined, { signal });
  } catch (error) {
    state.message = error.message;
  } finally {
    state.busy = false;
  }
}

export function toPlainSummary(text, maxLen = 320) {
  const plain = String(text ?? '')
    .replace(/^[ \t]*(?:```|~~~).*$/gm, '')
    .replace(/!?(?:\[([^\]]+)\])\([^\n)]*\)/g, '$1')
    .replace(/^[ \t]*(?:(?:#{1,6}|>+|[-+*]|\d+[.)])[ \t]+)+/gm, '')
    .replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '')
    .replace(/`+([^`]+)`+|(\*{1,3}|~~|\b_{1,3})(?=\S)(.+?)(?<=\S)\2/g,
      (_match, code, _marker, emphasis) => code ?? emphasis)
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxLen) return plain;
  return maxLen > 0 ? plain.slice(0, maxLen - 1).trimEnd() + '…' : '';
}

export function buildOverviewPayload(timeline, selectedTurnKey = '') {
  const edited = (timeline?.turns || []).filter(item => item.files?.length);
  const turn = edited.find(item => item.turnKey === selectedTurnKey)
    || edited.find(item => item.turnKey === timeline.latestEditedTurnKey)
    || edited.reduce((latest, item) => !latest || item.turnIndex > latest.turnIndex ? item : latest, null);
  if (!turn) return null;
  const review = turn.review || buildLocalFallbackReview(turn);
  const verdict = review.craftVerdict || turn.staticAnalysis || {};
  const status = verdict.status || 'watch';
  const isAI = Boolean(turn.review);
  return {
    turnKey: turn.turnKey,
    turnIndex: turn.turnIndex,
    source: isAI ? 'ai' : 'static',
    sourceLabel: isAI ? 'AI 深度解读' : '静态体检',
    status,
    statusLabel: { good: '结构健康', watch: '有可优化点', refactor: '建议重构' }[status] || '有可优化点',
    cohesionScore: score(verdict.cohesionScore),
    restraintScore: score(verdict.restraintScore),
    headline: review.headline || '本轮代码改动',
    userPrompt: toPlainSummary(turn.userPrompt || turn.userText, 120),
    summary: toPlainSummary(isAI ? (review.summary || turn.assistantSummary) : (turn.assistantSummary || review.summary)),
    addedLines: turn.totalAdded || 0,
    removedLines: turn.totalRemoved || 0,
    turns: edited.slice(-12).reverse().map(({ turnKey, turnIndex, files }) => ({ turnKey, turnIndex, fileCount: files.length })),
    notes: [verdict.cohesionNote && `复用 · ${verdict.cohesionNote}`, verdict.restraintNote && `克制 · ${verdict.restraintNote}`].filter(Boolean),
    highlights: isAI ? (review.changeHighlights || []).map(item => ({
      title: item.title,
      body: item.why,
    })) : [],
    files: turn.files.slice(0, 30).map((file, index) => {
      const path = file.relPath || file.path || '改动文件';
      const diff = file.diffLines ?? file.diffText ?? file.diffPreview ?? '';
      const lines = index >= 10 ? [] : Array.isArray(diff) ? diff : diff.split(/\r?\n/, 35);
      return {
        path,
        action: file.action,
        addedLines: file.addedLines || 0,
        removedLines: file.removedLines || 0,
        note: isAI && review.fileNotes && Object.hasOwn(review.fileNotes, path) ? review.fileNotes[path] : '',
        diffLines: lines.filter(line => typeof line === 'string' && line.length).slice(0, 35).map(line => line.slice(0, 160)),
      };
    }),
    fileCount: turn.files.length,
    findings: (review.findings || []).map(item => ({
      title: item.title,
      severity: item.severity,
      axis: item.axis,
      location: item.location || [item.file, item.lines].filter(Boolean).join(':'),
      explanation: item.explanation,
      suggestion: item.suggestion,
      refactorPrompt: item.refactorPrompt,
    })),
  };
}

function loadOverviewReview(conversationId) {
  const timeline = loadConversationTimeline({ conversationId, onlyLatest: false });
  return buildOverviewPayload(timeline, selectedTurns.get(conversationId));
}

function updateRenderer(endpoint, conversationId, review, interactive) {
  const update = interactive ? {
    ...updater.snapshot(),
    workspace: workspaceReviews.get(conversationId) || null,
  } : null;
  return evaluateOverview(endpoint, buildOverviewExpression(conversationId, review, update));
}

export function evaluateOverview(endpoint, expression) {
  return new Promise((resolvePromise, reject) => {
    const socket = new WebSocket(endpoint);
    let settled = false;
    const timer = setTimeout(() => finish(new Error('桌面调试接口响应超时。')), 4000);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolvePromise(value);
    }
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    }, { once: true });
    socket.addEventListener('error', () => finish(new Error('无法连接桌面调试窗口。')), { once: true });
    socket.addEventListener('close', () => finish(new Error('桌面调试连接已关闭。')), { once: true });
    socket.addEventListener('message', ({ data }) => {
      let response;
      try { response = JSON.parse(data); } catch { return finish(new Error('桌面调试消息解析失败。')); }
      if (response?.id !== 1) return;
      if (response.error || response.result?.exceptionDetails) {
        const detail = response.result?.exceptionDetails?.exception?.description
          || response.result?.exceptionDetails?.text
          || response.error?.message
          || '';
        finish(new Error(detail ? `总览组件执行失败：${detail}` : '总览组件执行失败。'));
      } else {
        finish(null, response.result?.result?.value);
      }
    });
  });
}

async function refresh(remove = false) {
  const port = Number((await readFile(portFile, 'utf8')).split('\n')[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Antigravity 调试端口不可用。');
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (!response.ok) throw new Error(`Antigravity 调试接口返回 HTTP ${response.status}。`);
  const active = [];
  for (const target of await response.json()) {
    if (target?.type !== 'page' || !target.webSocketDebuggerUrl || !target.url) continue;
    let page;
    let endpoint;
    try {
      page = new URL(target.url);
      endpoint = new URL(target.webSocketDebuggerUrl);
    } catch {
      continue;
    }
    if (page.protocol !== 'https:' || !['127.0.0.1', 'localhost', '[::1]'].includes(page.hostname)) continue;
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || endpoint.port !== String(port) || !endpoint.pathname.startsWith('/devtools/page/')) continue;
    const [, id] = page.pathname.match(/^\/c\/([^/]+)/) || [];
    if (!isValidConversationId(id) && !remove) continue;
    const review = remove ? null : loadOverviewReview(id);
    active.push(updateRenderer(endpoint, id || '', review, !remove && !once));
  }
  return Promise.allSettled(active);
}

function applyRefreshResults(results, signal) {
  const action = results.find(result => result.value?.action)?.value.action;
  if (action) void updater.handle(action);
  for (const { value } of results) {
    if (!value) continue;
    if (value.selectedTurnKey) setBounded(selectedTurns, value.conversationId, value.selectedTurnKey);
    if (value.clearWorkspaceReview && !workspaceReviews.get(value.conversationId)?.busy) {
      workspaceReviews.delete(value.conversationId);
    }
    if (value.reviewRequest) void handleReview(value.conversationId, value.reviewRequest, signal);
  }
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

async function runOnceMode() {
  try {
    const results = await refresh(clear);
    console.log(JSON.stringify(results.map(result => result.status === 'fulfilled' ? result.value : { error: result.reason.message })));
    if (!clear && !results.some(result => result.value?.rendered)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

async function runWatchLoop() {
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  console.log('VibeCraft 正在同步 Antigravity 的右侧总览。');
  let lastError = '';
  while (!stop.signal.aborted) {
    try {
      applyRefreshResults(await refresh(), stop.signal);
      lastError = '';
    } catch (error) {
      if (error.message !== lastError) console.error(error.message);
      lastError = error.message;
    }
    if (!stop.signal.aborted) await delay(2500, undefined, { signal: stop.signal }).catch(() => {});
  }
  await refresh(true).catch(() => {});
}

async function main() {
  if (typeof WebSocket !== 'function') {
    console.error('VibeCraft 总览需要 Node.js 22 或更新版本。');
    process.exitCode = 1;
    return;
  }
  if (once || clear) {
    await runOnceMode();
    return;
  }
  await runWatchLoop();
}

function canonicalPath(p) {
  try { return realpathSync(p); } catch { return resolve(p); }
}

const isDirectRun = process.argv[1] && canonicalPath(fileURLToPath(import.meta.url)) === canonicalPath(process.argv[1]);
if (isDirectRun) await main();
