import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCodexWorkspaceAudit } from '../scripts/codex-workspace-audit.mjs';
import { fileURLToPath } from 'node:url';
import { recordHookEdit } from '../lib/review-store.mjs';
import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';
import { buildOverviewPayload, toPlainSummary } from '../scripts/overview.mjs';
import { buildOverviewExpression, renderOverviewCard } from '../scripts/overview-card.js';
import { checkOverviewUpdate, installOverviewUpdate } from '../scripts/overview-updates.mjs';
import { reviewWorkspace } from '../scripts/overview-review.mjs';

test('Overview builds a bounded, structured payload for the selected edited turn', () => {
  assert.equal(toPlainSummary('### 标题\n- **说明**与`代码`\n1. [文档](https://example.com)'), '标题 说明与代码 文档');
  assert.equal(toPlainSummary('123456', 4), '123…');
  assert.equal(buildOverviewPayload({ turns: [{ files: [] }] }), null);
  const finding = {
    title: '提取校验逻辑',
    severity: 'medium',
    axis: 'duplication',
    file: 'src/app.js',
    lines: '12–16',
    explanation: '校验条件重复',
    suggestion: '复用同一个校验函数',
    refactorPrompt: '提取并复用校验函数',
  };
  const first = {
    turnIndex: 1,
    turnKey: 'turn-1',
    userPrompt: '**更新校验**',
    files: Array.from({ length: 32 }, (_, index) => ({
      relPath: index === 0 ? finding.file : `src/file-${index}.js`,
      action: 'edit',
      addedLines: 3,
      removedLines: 1,
      diffLines: ['@@ -1 +1 @@', '-old', ...Array(40).fill('+' + 'x'.repeat(200))],
    })),
    totalAdded: 96,
    totalRemoved: 32,
    review: {
      summary: '- 更新校验规则',
      craftVerdict: { status: 'watch', cohesionScore: 72, restraintScore: 83 },
      findings: [finding],
      fileNotes: { [finding.file]: '使用新规则' },
    },
  };
  const latest = { ...first, turnKey: 'turn-3', turnIndex: 3, files: first.files.slice(0, 1) };
  const timeline = { latestEditedTurnKey: latest.turnKey, turns: [first, { turnKey: 'turn-2', files: [] }, latest] };
  const payload = buildOverviewPayload(timeline, first.turnKey);
  assert.equal(buildOverviewPayload(timeline, 'missing').turnKey, latest.turnKey);
  assert.equal(payload.turnKey, first.turnKey);
  assert.deepEqual(payload.turns, [
    { turnKey: 'turn-3', turnIndex: 3, fileCount: 1 },
    { turnKey: 'turn-1', turnIndex: 1, fileCount: 32 },
  ]);
  assert.deepEqual([payload.cohesionScore, payload.restraintScore], [72, 83]);
  assert.equal(payload.statusLabel, '有可优化点');
  assert.equal(payload.userPrompt, '更新校验');
  assert.equal(payload.summary, '更新校验规则');
  const { file, lines, ...structuredFinding } = finding;
  assert.deepEqual(payload.findings, [{ ...structuredFinding, location: `${file}:${lines}` }]);
  assert.equal(payload.fileCount, 32);
  assert.equal(payload.files.length, 30);
  assert.equal(payload.files[0].note, '使用新规则');
  assert.equal(payload.files[0].diffLines.length, 35);
  assert.deepEqual(payload.files[0].diffLines.slice(0, 2), ['@@ -1 +1 @@', '-old']);
  assert.equal(payload.files[0].diffLines[2].length, 160);
  assert.deepEqual(payload.files[10].diffLines, []);
  assert.equal(typeof new Function('return ' + renderOverviewCard.toString())(), 'function');
  assert.equal(typeof new Function('return () => ' + buildOverviewExpression('conv-1', payload, null))(), 'function');
});

test('Overview selects stable updates and only installs the checked tag and version', async () => {
  const target = mkdtempSync(join(tmpdir(), 'vibecraft-update-test-'));
  const commit = 'a'.repeat(40);
  const otherCommit = 'b'.repeat(40);
  const manifest = version => JSON.stringify({ name: 'vibecraft', version });
  let observedCommit = otherCommit;
  let artifactVersion = '0.10.0';
  let installs = 0;
  let refs = '';
  const command = async (name, args) => {
    if (args[0] === 'ls-remote') {
      assert.equal(args.at(-1), 'https://github.com/congge114/vibecraft-updates.git');
      return { stdout: refs };
    }
    if (args[0] === 'clone') {
      assert.equal(args[args.indexOf('--branch') + 1], 'v0.10.0');
      writeFileSync(join(args.at(-1), 'plugin.json'), manifest(artifactVersion));
    } else if (args.includes('rev-parse')) {
      return { stdout: observedCommit };
    } else if (name === 'agy' && args[1] === 'install') {
      installs++;
      writeFileSync(join(target, 'plugin.json'), readFileSync(join(args[2], 'plugin.json')));
    }
    return { stdout: '' };
  };
  try {
    writeFileSync(join(target, 'plugin.json'), manifest('0.9.0'));
    const options = { command, target };
    assert.match((await checkOverviewUpdate(options)).message, /还没有发布版本/);
    refs = `${otherCommit}\trefs/tags/v1.0.0-beta.1\r\n${commit}\trefs/tags/v0.10.0\r\n${otherCommit}\trefs/tags/v0.9.0\r\n`;
    const { release } = await checkOverviewUpdate(options);
    assert.equal(release.tag, 'v0.10.0');
    await assert.rejects(installOverviewUpdate(release, options), /标签已变动/);
    observedCommit = commit;
    artifactVersion = '0.11.0';
    await assert.rejects(installOverviewUpdate(release, options), /版本与发布标签不一致/);
    assert.equal(installs, 0);
    artifactVersion = '0.10.0';
    assert.match(await installOverviewUpdate(release, options), /已安装 v0.10.0/);
    assert.equal(installs, 1);
    assert.match((await checkOverviewUpdate(options)).message, /已是最新版本/);

    // Verify codex-runtime update mode works without agy CLI
    const codexTarget = mkdtempSync(join(tmpdir(), 'vibecraft-codex-upd-'));
    try {
      writeFileSync(join(codexTarget, 'plugin.json'), manifest('0.9.0'));
      const codexRes = await installOverviewUpdate(release, { command, target: codexTarget, mode: 'codex-runtime' });
      assert.match(codexRes, /已更新至 v0.10.0/);
      assert.equal(installs, 1, 'codex-runtime mode must not call agy install');
    } finally {
      rmSync(codexTarget, { recursive: true, force: true });
    }
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});

test('Overview workspace review validates paths, supports all 3 modes, and tolerates trailing non-JSON stream lines', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vibecraft-review-test-'));
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'app.js'), 'export const ok = 1;\n');
    const prompts = [];
    const mockCommand = async (bin, args) => {
      assert.equal(bin, 'agy');
      prompts.push(args.at(-1));
      return {
        stdout: [
          JSON.stringify({ event: 'step', text: 'scanning' }),
          JSON.stringify({ result: { status: 'SUCCESS', response: '审查完成：无严重问题。' } }),
          'trailing non-json log line',
        ].join('\n'),
      };
    };

    await assert.rejects(reviewWorkspace('', { mode: 'all' }, mockCommand), /尚未识别当前会话的项目目录/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'file', text: '../secret.txt' }, mockCommand), /找不到该项目内的文件/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'file', text: '/etc/passwd' }, mockCommand), /相对路径/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'business', text: '' }, mockCommand), /业务描述/);
    await assert.rejects(reviewWorkspace(cwd, { mode: 'unknown' }, mockCommand), /未知的审查类型/);

    const allRes = await reviewWorkspace(cwd, { mode: 'all' }, mockCommand);
    const fileRes = await reviewWorkspace(cwd, { mode: 'file', text: 'src/app.js' }, mockCommand);
    const bizRes = await reviewWorkspace(cwd, { mode: 'business', text: '用户登录校验' }, mockCommand);
    assert.equal(allRes, '审查完成：无严重问题。');
    assert.equal(fileRes, '审查完成：无严重问题。');
    assert.equal(bizRes, '审查完成：无严重问题。');
    assert.match(prompts[1], /src\/app\.js|src\\\\app\.js/);
    assert.match(prompts[2], /用户登录校验/);
    assert.match(prompts[0], /不要生成实施计划/);
    assert.match(prompts[0], /无需调用 MCP/);
    assert.match(prompts[0], /最终聊天回复中写出完整中文报告/);

    const withResult = result => async () => ({ stdout: JSON.stringify({ event: 'result', result }) });
    assert.match(await reviewWorkspace(cwd, { mode: 'all' }, withResult({ status: 'SUCCESS', response: '  ' })), /最终聊天回复为空/);
    assert.match(await reviewWorkspace(cwd, { mode: 'all' }, withResult({ status: 'ERROR', error: '服务不可用' })), /服务不可用/);
    assert.match(await reviewWorkspace(cwd, { mode: 'all' }, async () => ({ stdout: '' })), /没有发送结束事件/);

    assert.match(await reviewWorkspace(cwd, { mode: 'all' }, withResult({
      status: 'SUCCESS', response: '', denied_actions: [{ action: 'mcp', display_name: '批量搜索' }],
    })), /工具权限请求被拒绝.*批量搜索/);

    const enoentCommand = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    await assert.rejects(reviewWorkspace(cwd, { mode: 'all' }, enoentCommand), /无法启动 agy/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Turn Lens MCP App serves the right-pane UI and refreshes the requested conversation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-mcp-'));
  try {
    const env = { ...process.env, ANTIGRAVITY_APP_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: '' };
    const conversationId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const uri = 'ui://vibecraft/turn-lens.html';
    recordHookEdit({
      env,
      conversationId,
      cwd: dir,
      toolCall: { name: 'edit_file', args: { Path: join(dir, 'sample.js'), Target: 'old()', Replacement: 'updated()' } },
    });
    const requests = [
      ['initialize', { protocolVersion: '2025-11-25' }],
      ['tools/list'],
      ['resources/read', { uri }],
      ['tools/call', { name: 'show_turn_review', arguments: { conversationId } }],
      ['tools/call', { name: 'show_turn_review', arguments: {} }],
      ['tools/call', { name: 'refresh_turn_review', arguments: { conversationId: '00000000-0000-0000-0000-000000000000' } }],
      ['tools/call', { name: 'refresh_turn_review', arguments: { conversationId: '../invalid' } }],
    ];
    const entry = fileURLToPath(new URL('../scripts/turn-lens-mcp.mjs', import.meta.url));
    const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n');
    const results = execFileSync(process.execPath, [entry], { env, input, encoding: 'utf8' })
      .trim().split('\n').map(line => JSON.parse(line).result);

    assert.ok(results[0].capabilities.resources);
    assert.equal(results[1].tools[0]._meta.ui.resourceUri, uri);
    assert.equal(results[1].tools[0]._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
    const [panel] = results[2].contents;
    assert.equal(panel.mimeType, 'text/html;profile=mcp-app');
    assert.match(panel.text, /ui\/initialize/);
    assert.doesNotMatch(panel.text, /(?:src|href)="\/(preload\.js|app\.js|styles\.css|logo\.svg)"/);
    assert.match(results[3].content[0].text, /1 个文件/);
    assert.equal(results[3]._meta.timeline.turns[0].files[0].relPath, 'sample.js');
    const overview = buildOverviewPayload(results[3]._meta.timeline);
    assert.ok(overview.files[0].diffLines.some(line => line.startsWith('+') && line.includes('updated()')),
      JSON.stringify(results[3]._meta.timeline.turns[0].files[0]));
    assert.match(results[4].content[0].text, /当前会话/);
    assert.deepEqual(results[5]._meta.timeline.turns, []);
    assert.equal(results[6].isError, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex workspace audits run the Codex CLI read-only and return its final report', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-codex-cli-'));
  try {
    const prompts = [];
    writeFileSync(join(dir, 'refund.js'), 'export const refund = () => 0;');
    const command = async (bin, args) => {
      assert.match(bin, /(?:^|[\\/])codex(?:\.exe)?$/);
      assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
      assert.ok(args.includes('--ephemeral'));
      prompts.push(args.at(-1));
      writeFileSync(args[args.indexOf('--output-last-message') + 1], '完整报告');
    };
    for (const [mode, text] of [['all', ''], ['file', 'refund.js'], ['business', '如何退款？']]) {
      assert.equal(await runCodexWorkspaceAudit(dir, { mode, text }, command), '完整报告');
    }
    assert.match(prompts[0], /整个项目/);
    assert.match(prompts[1], /refund\.js/);
    assert.match(prompts[2], /如何退款/);
    await assert.rejects(runCodexWorkspaceAudit(dir, { mode: 'file', text: '../outside.js' }, command), /项目内的文件/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex thread entrypoint reviews a local Git workspace and detects later edits', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'vibecraft-codex-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd });
    writeFileSync(join(cwd, 'sample.js'), 'const staged = true;\n');
    execFileSync('git', ['add', 'sample.js'], { cwd });
    writeFileSync(join(cwd, 'sample.js'), 'const staged = true;\nconst unstaged = true;\n');
    writeFileSync(join(cwd, 'new.js'), 'const newFile = 1;\n');
    const entry = fileURLToPath(new URL('../scripts/turn-lens-mcp.mjs', import.meta.url));
    function invoke(requests) {
      const input = requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n');
      return execFileSync(process.execPath, [entry, '--codex'], { input, encoding: 'utf8' })
        .trim().split('\n').map(line => JSON.parse(line).result);
    }
    const [catalog, result] = invoke([
      ['tools/list'],
      ['tools/call', { name: 'show_workspace_review', arguments: { workspaceRoot: cwd } }],
    ]);
    assert.deepEqual(catalog.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'thread' }]);
    const auditTools = catalog.tools.filter(tool => /workspace_audit$/.test(tool.name));
    assert.equal(auditTools.length, 2);
    for (const tool of auditTools) assert.deepEqual(tool._meta.ui.visibility, ['app']);
    const [panel, expired] = invoke([
      ['resources/read', { uri: catalog.tools[0]._meta.ui.resourceUri }],
      ['tools/call', { name: 'get_workspace_audit', arguments: { id: 'expired' } }],
    ]);
    assert.equal(panel.contents[0]._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
    assert.match(panel.contents[0].text, /id="workspace-audit-form"/);
    assert.equal(expired.isError, true);
    assert.equal(result._meta.timeline.turns[0].totalAdded, 3);
    const request = ['tools/call', {
      name: 'refresh_workspace_review', arguments: { workspaceRoot: cwd, etag: result._meta.timeline.etag },
    }];
    assert.equal(invoke([request])[0]._meta.timeline.unchanged, true);
    writeFileSync(join(cwd, 'new.js'), 'const newFile = 2;\n');
    assert.notEqual(invoke([request])[0]._meta.timeline.etag, result._meta.timeline.etag);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Turn Lens standalone server serves UI assets, settings, timeline, and BYOK review', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibecraft-ui-'));
  const appData = join(dir, 'appdata');
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  mkdirSync(join(appData, 'brain', convId), { recursive: true });

  const env = {
    ...process.env,
    ANTIGRAVITY_APP_DATA_DIR: appData,
    VIBECRAFT_DATA_DIR: join(appData, 'plugin_data', 'vibecraft'),
  };

  const server = await startStandaloneServer({ port: 0, env });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /VibeCraft/);
    assert.match(html, /<dialog id="settings-dialog"/);

    const preloadRes = await fetch(`${base}/preload.js`);
    assert.equal(preloadRes.status, 200);

    const timelineRes = await fetch(`${base}/api/timeline?conversationId=${convId}`);
    assert.equal(timelineRes.status, 200);
    const timeline = await timelineRes.json();
    assert.equal(timeline.conversationId, convId);
    assert.deepEqual(timeline.turns, []);

    const updateRes = await fetch(`${base}/api/settings/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewMode: 'manual', minChangedLinesForAuto: 12 }),
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.settings.reviewMode, 'manual');
    assert.equal(updated.settings.minChangedLinesForAuto, 12);

    const badConv = await fetch(`${base}/api/timeline?conversationId=../../etc/passwd`);
    assert.equal(badConv.status, 400);

    const badTurnReview = await fetch(`${base}/api/review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId, turnKey: 'turn-999' }),
    });
    assert.equal(badTurnReview.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
