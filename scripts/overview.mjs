import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildLocalFallbackReview } from '../lib/ai-reviewer.mjs';
import { isValidConversationId } from '../lib/paths.mjs';
import { loadConversationTimeline } from '../lib/review-store.mjs';
import { renderOverviewCard } from './overview-card.js';
import { checkOverviewUpdate, installOverviewUpdate } from './overview-updates.mjs';

const portFile = process.env.ANTIGRAVITY_CDP_PORT_FILE || join(
  homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'
);
const once = process.argv.includes('--once');
const clear = process.argv.includes('--clear');
const score = (value) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value))) : '—';
const overviewUpdates = { message: '', busy: false, release: null };

async function handleUpdate(action) {
  const { release } = overviewUpdates;
  if (overviewUpdates.busy || (action !== 'check' && (!release || action !== `install:${release.tag}`))) return;
  Object.assign(overviewUpdates, { busy: true, release: null, message: action === 'check' ? '正在检查更新…' : '正在安装…' });
  try {
    const result = action === 'check' ? await checkOverviewUpdate() : { message: await installOverviewUpdate(release) };
    Object.assign(overviewUpdates, result);
  } catch (error) {
    const commandFailed = error.cmd || error.code === 'ENOENT';
    overviewUpdates.message = commandFailed ? '更新失败，请检查网络及 Git、agy 命令是否可用。' : error.message;
    console.error(error.stderr || error.message);
  } finally {
    overviewUpdates.busy = false;
  }
}

function loadOverviewReview(conversationId) {
  const timeline = loadConversationTimeline({ conversationId, onlyLatest: true });
  const turn = timeline.turns.find(item => item.turnKey === timeline.latestEditedTurnKey);
  if (!turn?.files.length) return null;
  const review = turn.review || buildLocalFallbackReview(turn);
  const verdict = review.craftVerdict || turn.staticAnalysis || {};
  const status = { good: '结构健康', watch: '有可优化点', refactor: '建议重构' }[verdict.status];
  return {
    headline: review.headline || '本轮代码改动',
    summary: turn.review ? review.summary : turn.assistantSummary?.slice(0, 450),
    scores: [status, `复用 ${score(verdict.cohesionScore)} / 克制 ${score(verdict.restraintScore)}`].filter(Boolean).join(' · '),
    details: `第 ${turn.turnIndex} 轮 · ${turn.files.length} 个文件 · +${turn.totalAdded || 0} / -${turn.totalRemoved || 0}`,
    notes: [verdict.cohesionNote && `复用 · ${verdict.cohesionNote}`, verdict.restraintNote && `克制 · ${verdict.restraintNote}`].filter(Boolean),
    highlights: turn.review ? (review.changeHighlights || []).map(item => ({
      title: item.title,
      body: item.why,
    })) : [],
    files: turn.files.slice(0, 40).map(file => {
      const path = file.relPath || file.path || '改动文件';
      return {
        title: `${path}  +${file.addedLines || 0} / -${file.removedLines || 0}`,
        body: turn.review && review.fileNotes && Object.hasOwn(review.fileNotes, path) ? review.fileNotes[path] : '',
      };
    }),
    fileCount: turn.files.length,
    findings: (review.findings || []).map(item => ({
      title: item.title,
      body: [[item.file, item.lines].filter(Boolean).join(':'), item.explanation, item.suggestion].filter(Boolean).join('\n'),
    })),
  };
}

function updateRenderer(endpoint, conversationId, review, interactive) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    const timer = setTimeout(() => finish(new Error('Antigravity 调试接口响应超时。')), 4000);
    function finish(error, value) {
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve(value);
    }
    socket.addEventListener('open', () => {
      const update = interactive ? {
        message: overviewUpdates.message,
        busy: overviewUpdates.busy,
        tag: overviewUpdates.release?.tag,
      } : null;
      const expression = `(${renderOverviewCard})(${JSON.stringify(conversationId)},${JSON.stringify(review)},${JSON.stringify(update)})`;
      socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    }, { once: true });
    socket.addEventListener('error', () => finish(new Error('无法连接 Antigravity 调试窗口。')), { once: true });
    socket.addEventListener('message', ({ data }) => {
      const response = JSON.parse(data);
      if (response.id !== 1) return;
      if (response.error || response.result?.exceptionDetails) {
        finish(new Error('Antigravity 总览组件执行失败。'));
      } else {
        finish(null, response.result.result.value);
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
    if (target.type !== 'page' || !target.webSocketDebuggerUrl) continue;
    const page = new URL(target.url);
    const endpoint = new URL(target.webSocketDebuggerUrl);
    if (page.protocol !== 'https:' || !['127.0.0.1', 'localhost', '[::1]'].includes(page.hostname)) continue;
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || endpoint.port !== String(port) || !endpoint.pathname.startsWith('/devtools/page/')) continue;
    const [, id] = page.pathname.match(/^\/c\/([^/]+)/) || [];
    if (!isValidConversationId(id) && !remove) continue;
    const review = remove ? null : loadOverviewReview(id);
    active.push(updateRenderer(endpoint, id || '', review, !remove && !once));
  }
  return Promise.allSettled(active);
}

if (typeof WebSocket !== 'function') {
  console.error('VibeCraft 总览需要 Node.js 22 或更新版本。');
  process.exitCode = 1;
} else if (once || clear) {
  try {
    const results = await refresh(clear);
    console.log(JSON.stringify(results.map(result => result.status === 'fulfilled' ? result.value : { error: result.reason.message })));
    if (!clear && !results.some(result => result.value?.rendered)) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
} else {
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
  console.log('VibeCraft 正在同步 Antigravity 的右侧总览。');
  let lastError = '';
  while (!stop.signal.aborted) {
    try {
      const results = await refresh();
      const action = results.find(result => result.value?.action)?.value.action;
      if (action) void handleUpdate(action);
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
      lastError = '';
    } catch (error) {
      if (error.message !== lastError) console.error(error.message);
      lastError = error.message;
    }
    if (!stop.signal.aborted) await delay(2500, undefined, { signal: stop.signal }).catch(() => {});
  }
  await refresh(true).catch(() => {});
}
