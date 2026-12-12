import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCodexWorkspaceReview } from '../lib/codex-workspace-review.mjs';
import { runCodexAuditIntoState } from './codex-workspace-audit.mjs';
import { buildOverviewPayload } from './overview.mjs';
import { buildOverviewExpression } from './overview-card.js';
import { createOverviewUpdater } from './overview-updates.mjs';

const home = join(homedir(), 'Library/Application Support/VibeCraft');
const updater = createOverviewUpdater({ target: join(home, 'runtime'), mode: 'codex-runtime' });
let projects = [];
try {
  const parsed = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8'));
  if (Array.isArray(parsed)) projects = parsed;
} catch {
  projects = [];
}
const roots = new Map();
for (const path of projects) {
  const name = basename(path);
  roots.set(name, roots.has(name) ? null : path);
}

// Chromium pipe messages are NUL-delimited JSON on inherited descriptors 3 and 4.
const profileArgs = process.argv.includes('--default-profile')
  ? []
  : ['--user-data-dir=' + join(home, 'CodexProfile')];
const appPath = process.env.VIBECRAFT_CODEX_APP || '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
const app = spawn(appPath, [
  ...profileArgs, '--remote-debugging-pipe',
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const pending = new Map();
let sequence = 0;
let buffer = '';
app.stdio[4].setEncoding('utf8');
app.stdio[4].on('data', chunk => {
  const frames = (buffer + chunk).split('\0');
  buffer = frames.pop();
  for (const frame of frames) {
    if (!frame) continue;
    const message = JSON.parse(frame);
    pending.get(message.id)?.(message);
  }
});
app.stdio[3].on('error', () => app.stdio[3].destroy());
app.on('exit', () => process.exit(0));
function call(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(method + ' timeout'));
    }, 5000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    });
    app.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

const sessions = new Map();
const states = new Map();

function identifyProject() {
  const panel = document.querySelector('[data-summary-panel-variant="summary"]');
  const rows = panel?.querySelector('header')?.closest('section')?.innerText.split('\n');
  return rows?.find(line => line.includes(' · '))?.split(' · ')[0] || '';
}

async function update({ targetId, title }) {
  if (!sessions.has(targetId)) {
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    sessions.set(targetId, sessionId);
  }
  const session = sessions.get(targetId);
  async function evaluate(expression) {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (response.exceptionDetails) throw new Error('Card rendering failed');
    return response.result.value;
  }
  const project = await evaluate('(' + identifyProject + ')()');
  const root = roots.get(project);
  if (!root) {
    const emptyResult = await evaluate(buildOverviewExpression(title, null, { codex: true, project, ...updater.snapshot() }));
    if (emptyResult?.action) void updater.handle(emptyResult.action);
    return;
  }
  if (!states.has(root)) states.set(root, { refreshAt: 0 });
  const state = states.get(root);
  if (Date.now() >= state.refreshAt) {
    state.refreshAt = Date.now() + 6000;
    const timeline = await loadCodexWorkspaceReview(root, state.etag);
    if (!timeline.unchanged) {
      state.etag = timeline.etag;
      state.review = buildOverviewPayload(timeline);
    }
  }
  const options = { codex: true, project, canAudit: true, workspace: state.workspace, ...updater.snapshot() };
  const result = await evaluate(buildOverviewExpression(title, state.review, options));
  if (result?.rendered && !state.mounted) {
    console.log('VibeCraft card mounted');
    state.mounted = true;
  }
  if (result?.action) void updater.handle(result.action);
  if (state.workspace?.busy) return;
  if (result?.clearWorkspaceReview) state.workspace = null;
  if (result?.reviewRequest) void runCodexAuditIntoState(state, root, result.reviewRequest);
}

let lastError;
let pageCount;
while (app.exitCode === null) {
  try {
    const { targetInfos } = await call('Target.getTargets');
    const pages = targetInfos.filter(t => t.type === 'page' && t.url.startsWith('app://-/index.html'));
    if (pages.length !== pageCount) {
      pageCount = pages.length;
      console.log('Codex windows', pageCount);
    }
    for (const key of sessions.keys()) {
      if (!pages.some(page => page.targetId === key)) sessions.delete(key);
    }
    for (const page of pages) await update(page);
    lastError = '';
  } catch (error) {
    if (lastError !== error.message) console.error(error.message);
    lastError = error.message;
  }
  await delay(1500);
}
