import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { runCodexAuditIntoState } from './codex-workspace-audit.mjs';
import { buildOverviewPayload, evaluateOverview } from './overview.mjs';
import { buildOverviewExpression } from './overview-card.js';
import { createOverviewUpdater } from './overview-updates.mjs';

const [profile, title] = process.argv.slice(2);
if (!profile || !title) throw new Error('请指定独立实例配置目录和目标对话标题。');
const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('调试端口无效。');
const origin = '127.0.0.1:' + port;
const pages = await (await fetch('http://' + origin + '/json/list', { redirect: 'error' })).json();
const page = pages.find(item => item.type === 'page' && item.title === title && item.url.startsWith('app://-/index.html'));
if (!page) throw new Error('请在独立实例中打开目标对话。');
const endpoint = new URL(page.webSocketDebuggerUrl);
if (endpoint.origin !== 'ws://' + origin || !endpoint.pathname.startsWith('/devtools/page/')) throw new Error('窗口地址无效。');

const root = process.cwd();
const updater = createOverviewUpdater({
  target: process.env.VIBECRAFT_CODEX_RUNTIME || join(homedir(), 'Library/Application Support/VibeCraft/runtime'),
  mode: 'codex-runtime',
});
let review;
let etag;
const state = { workspace: null };
let running = true;
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { running = false; });

let refreshAt = 0;
try {
  while (running) {
    if (Date.now() >= refreshAt) {
      const timeline = await loadCodexWorkspaceReview(root, etag);
      if (!timeline.unchanged) {
        etag = timeline.etag;
        review = buildOverviewPayload(timeline);
        console.log('工作区改动文件数', review?.fileCount || 0);
      }
      refreshAt = Date.now() + 6000;
    }
    const update = { codex: true, canAudit: true, project: basename(root), workspace: state.workspace, ...updater.snapshot() };
    const result = await evaluateOverview(endpoint, buildOverviewExpression(title, review, update));
    if (result?.action) void updater.handle(result.action);
    if (result?.clearWorkspaceReview && !state.workspace?.busy) state.workspace = null;
    if (result?.reviewRequest && !state.workspace?.busy) {
      void runCodexAuditIntoState(state, root, result.reviewRequest, (ws) => console.log('审查返回字符数', ws.message.length));
    }
    await delay(1200);
  }
} finally {
  await evaluateOverview(endpoint, buildOverviewExpression(title, null, null)).catch(() => {});
}
