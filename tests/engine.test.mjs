import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PLUGIN_ROOT, isPathInside } from '../lib/paths.mjs';
import { createSettingsStore, validateBaseUrl } from '../lib/settings.mjs';
import { cleanUserText, extractToolEdits, isEditToolCall, parseTranscriptTurns } from '../lib/transcript-parser.mjs';
import { analyzeTurnCraft, isAnalyzableCodeFile } from '../lib/craft-analyzer.mjs';
import { finalizeHookTurn, loadConversationTimeline, recordHookEdit, saveTurnReview } from '../lib/review-store.mjs';
import { buildLocalFallbackReview, normalizeReviewPayload, requestByokReview } from '../lib/ai-reviewer.mjs';
import { ARTIFACT_FILENAME } from '../lib/review-presenter.mjs';
import { assertSafeTargetDir, runInstaller } from '../scripts/install.mjs';

function makeTempDir(prefix = 'vibecraft-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('cleanUserText strips Antigravity XML wrappers and ignores pure slash commands', () => {
  const wrapped = '<USER_REQUEST>\n帮我整理重复逻辑\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
  assert.equal(cleanUserText(wrapped), '帮我整理重复逻辑');
  assert.equal(cleanUserText('/compact'), '');
  assert.equal(cleanUserText('<USER_REQUEST>/clear</USER_REQUEST>'), '');
});

test('extractToolEdits parses edit_file, write_file, and apply_edits calls safely', () => {
  const edit1 = extractToolEdits({
    name: 'edit_file',
    args: { Path: '/repo/src/a.js', Target: 'const x = 1;\n', Replacement: 'const x = 2;\nconst y = 3;\n' },
  }, '/repo');
  assert.equal(edit1.length, 1);
  assert.equal(edit1[0].relPath, 'src/a.js');
  assert.equal(edit1[0].action, 'edit');
  assert.ok(edit1[0].addedLines >= 1);

  const batch = extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: {
      cwd: '/repo',
      edits: [
        { path: 'src/b.js', create: 'export const ok = true;\n' },
        { path: 'src/c.js', hunks: [{ target: 'old()', replacement: 'newOne()\nnewTwo()' }] },
      ],
    },
  }, '/repo');
  assert.equal(batch.length, 2);
  assert.equal(batch[0].action, 'create');
  assert.equal(batch[1].relPath, 'src/c.js');

  const wtf = extractToolEdits({
    name: 'write_to_file',
    args: { TargetFile: '/repo/src/d.js', CodeContent: 'export const v = 1;\n', Overwrite: true },
  }, '/repo');
  assert.equal(wtf.length, 1);
  assert.equal(wtf[0].relPath, 'src/d.js');
  assert.equal(wtf[0].action, 'edit');

  assert.deepEqual(extractToolEdits({ name: 'read_file', args: { Path: '/repo/x.js' } }, '/repo'), []);
});

test('parseTranscriptTurns segments turns and recovers truncated fields from full log', () => {
  const dir = makeTempDir();
  try {
    const compactPath = join(dir, 'transcript.jsonl');
    const fullPath = join(dir, 'transcript_full.jsonl');

    const compactLines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-12T01:00:00Z', content: '<USER_REQUEST>优化解析器</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:10Z',
        content: '正在修改...',
        truncated_fields: ['tool_calls'],
        tool_calls: [],
      }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-12T01:00:20Z', content: '已完成解析器优化。' }),
      'not valid json line',
    ];
    const fullLines = [
      compactLines[0],
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:10Z',
        content: '正在修改...',
        tool_calls: [
          { name: 'edit_file', args: { Path: '/repo/src/parser.js', Target: 'a\n', Replacement: 'a\nb\nc\n' } },
        ],
      }),
      compactLines[2],
    ];
    writeFileSync(compactPath, compactLines.join('\n') + '\n');
    writeFileSync(fullPath, fullLines.join('\n') + '\n');

    const parsed = parseTranscriptTurns(compactPath, { fullPath, workspaceRoot: '/repo' });
    assert.equal(parsed.turns.length, 1);
    assert.equal(parsed.turns[0].turnKey, 'turn-1');
    assert.equal(parsed.turns[0].userPrompt, '优化解析器');
    assert.equal(parsed.turns[0].files.length, 1);
    assert.equal(parsed.turns[0].files[0].relPath, 'src/parser.js');
    assert.match(parsed.turns[0].assistantSummary, /解析器优化/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft-analyzer detects both repeated copy-paste blocks and over-engineered factories', () => {
  const dir = makeTempDir();
  try {
    const dupFile = join(dir, 'dup.js');
    writeFileSync(dupFile, [
      'export function handleCreate(req) {',
      '  const token = req.headers.authorization;',
      '  if (!token || !token.startsWith("Bearer ")) {',
      '    return { status: 401, error: "unauthorized" };',
      '  }',
      '  const payload = JSON.parse(req.body || "{}");',
      '  if (!payload.name) return { status: 400, error: "missing name" };',
      '  return { status: 200, data: payload.name.trim() };',
      '}',
      '',
      'export function handleUpdate(req) {',
      '  const token = req.headers.authorization;',
      '  if (!token || !token.startsWith("Bearer ")) {',
      '    return { status: 401, error: "unauthorized" };',
      '  }',
      '  const payload = JSON.parse(req.body || "{}");',
      '  if (!payload.name) return { status: 400, error: "missing name" };',
      '  return { status: 200, data: payload.name.trim() };',
      '}',
    ].join('\n'));

    const overFile = join(dir, 'over.ts');
    writeFileSync(overFile, [
      'abstract class AbstractUserStrategyFactory {',
      '  abstract create(): UserStrategyAdapter;',
      '}',
      'class DefaultUserStrategyAdapter {',
      '  execute(a: boolean, b: boolean, c: boolean, d: boolean) {',
      '    return runCore(a, b, c, d);',
      '  }',
      '}',
      'function wrapRun(x: number) {',
      '  return runCore(x);',
      '}',
    ].join('\n'));

    const analysis = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [
        { path: dupFile, relPath: 'dup.js', action: 'create', addedLines: 19, removedLines: 0, diffPreview: '' },
        { path: overFile, relPath: 'over.ts', action: 'create', addedLines: 11, removedLines: 0, diffPreview: '' },
      ],
    });

    assert.ok(analysis.findings.some((f) => f.axis === 'duplication'), 'should detect duplicate code block');
    assert.ok(analysis.findings.some((f) => f.axis === 'overengineering'), 'should detect over-engineering patterns');
    assert.ok(analysis.cohesionScore < 92);
    assert.ok(analysis.restraintScore < 94);

    // JSON / Markdown files should not trigger false-positive code duplication alerts
    const jsonA = join(dir, 'a.json');
    const jsonB = join(dir, 'b.json');
    const sampleJson = JSON.stringify({ name: 'a', version: '1.0', desc: 'x', author: 'y', license: 'MIT' }, null, 2);
    writeFileSync(jsonA, sampleJson);
    writeFileSync(jsonB, sampleJson);
    const docsRes = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [
        { path: jsonA, relPath: 'a.json', action: 'create', addedLines: 7, removedLines: 0 },
        { path: jsonB, relPath: 'b.json', action: 'create', addedLines: 7, removedLines: 0 },
      ],
    });
    assert.equal(docsRes.findings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review-store + hook flow + save-review CLI integrate end-to-end', () => {
  const dir = makeTempDir();
  const convId = '11111111-2222-3333-4444-555555555555';
  const appData = join(dir, 'appdata');
  const brainDir = join(appData, 'brain', convId);
  const repoDir = join(dir, 'repo');
  const settingsDir = join(appData, 'plugin_data', 'vibecraft');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  try {
    const targetFile = join(repoDir, 'helper.js');
    writeFileSync(targetFile, 'export const add = (a, b) => a + b;\n'.repeat(10));

    const env = {
      ...process.env,
      ANTIGRAVITY_APP_DATA_DIR: appData,
      PLUGIN_DATA: settingsDir,
    };

    const recorded = recordHookEdit({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '新增一个加法工具函数',
      stepIdx: 4,
      toolCall: {
        name: 'write_file',
        args: { Path: targetFile, Content: 'export const add = (a, b) => a + b;\n'.repeat(10) },
      },
      env,
    });
    assert.ok(recorded);
    assert.equal(recorded.files.length, 1);

    const finalized = finalizeHookTurn({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '新增一个加法工具函数',
      env,
    });
    assert.ok(finalized.turn);
    assert.equal(finalized.hasReview, false);

    // Default reviewMode is now manual (non-intrusive); explicitly enable auto-agent to test Stop continuation
    const settingsStore = createSettingsStore({ settingsDir });
    assert.equal(settingsStore.get().reviewMode, 'manual');
    settingsStore.update({ reviewMode: 'auto-agent' });

    // Stop hook should trigger auto-agent review once when auto-agent is enabled
    const stopOut = execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'Stop'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
        lastUserInput: '新增一个加法工具函数',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
      env,
      encoding: 'utf8',
    });
    const stopJson = JSON.parse(stopOut);
    assert.equal(stopJson.decision, 'continue');
    assert.match(stopJson.reason, /VibeCraft:REVIEW_TURN/);

    // Save review via saveTurnReview and confirm Stop hook won't fire again
    saveTurnReview({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      turnKey: finalized.turn.turnKey,
      source: 'agent',
      env,
      review: {
        headline: '新增轻量加法工具函数',
        summary: '只写了一个简洁纯函数，没有过度封装。',
        craftVerdict: {
          status: 'good',
          cohesionScore: 95,
          restraintScore: 98,
          cohesionNote: '单一职责清晰。',
          restraintNote: '无冗余抽象。',
        },
        findings: [],
      },
    });

    const stopAgain = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'Stop'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
        lastUserInput: '新增一个加法工具函数',
        terminationReason: 'NO_TOOL_CALL',
        continuationActive: false,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(stopAgain, {});

    // Stop hook should have synced the native Artifact markdown + userFacing metadata below Task Progress
    const artifactMd = readFileSync(join(brainDir, ARTIFACT_FILENAME), 'utf8');
    const artifactMeta = JSON.parse(readFileSync(join(brainDir, `${ARTIFACT_FILENAME}.metadata.json`), 'utf8'));
    assert.match(artifactMd, /新增轻量加法工具函数/);
    assert.match(artifactMeta.summary, /复用 95 \/ 克制 98/);
    assert.equal(artifactMeta.userFacing, true);

    // PostInvocation hook should inject a zero-token inline user_markdown card once per saved review
    const postOut = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PostInvocation'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(postOut.injectSteps?.length, 1);
    assert.equal(postOut.injectSteps[0].systemMessage.systemMessage, '');
    assert.match(postOut.injectSteps[0].systemMessage.metadata.user_markdown, /新增轻量加法工具函数/);

    // Calling PostInvocation again for the same review must NOT spam duplicate inline cards
    const postAgain = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PostInvocation'], {
      input: JSON.stringify({
        conversationId: convId,
        artifactDirectoryPath: brainDir,
        cwd: repoDir,
      }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(postAgain, {});

    const timeline = loadConversationTimeline({ conversationId: convId, workspaceRoot: '', artifactDirectoryPath: brainDir, env });
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.workspaceRoot, repoDir, 'loadConversationTimeline should infer persisted workspaceRoot');
    assert.equal(timeline.turns[0].review.headline, '新增轻量加法工具函数');

    // PreInvocation must stay silent on casual chat and inject only on explicit Turn Lens / audit intents
    const preCasual = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PreInvocation'], {
      input: JSON.stringify({ conversationId: convId, invocationNum: 1, lastUserInput: '你好，今天天气怎么样' }),
      env,
      encoding: 'utf8',
    }));
    assert.deepEqual(preCasual, {});

    const preExplicit = JSON.parse(execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'PreInvocation'], {
      input: JSON.stringify({ conversationId: convId, invocationNum: 1, lastUserInput: '在右栏打开 VibeCraft 改动解释' }),
      env,
      encoding: 'utf8',
    }));
    assert.equal(preExplicit.injectSteps?.length, 1);
    assert.match(preExplicit.injectSteps[0].systemMessage.systemMessage, new RegExp(convId));

    // SessionStart should persist workspaceRoot for a brand-new 0-edit conversation
    const freshConvId = '33333333-4444-5555-6666-777777777777';
    const freshBrain = join(appData, 'brain', freshConvId);
    mkdirSync(freshBrain, { recursive: true });
    execFileSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'hook.mjs'), 'SessionStart'], {
      input: JSON.stringify({ conversationId: freshConvId, artifactDirectoryPath: freshBrain, workspacePaths: [repoDir] }),
      env,
      encoding: 'utf8',
    });
    const freshTimeline = loadConversationTimeline({ conversationId: freshConvId, artifactDirectoryPath: freshBrain, env });
    assert.equal(freshTimeline.workspaceRoot, repoDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings validation and BYOK reviewer normalize structured output', async () => {
  const dir = makeTempDir();
  try {
    assert.throws(() => validateBaseUrl('http://example.com/v1'));
    assert.equal(validateBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');

    const store = createSettingsStore({ settingsDir: dir });
    const updated = store.update({
      reviewMode: 'byok-silent',
      aiProvider: 'openai',
      aiBaseUrl: 'http://127.0.0.1:11434/v1',
      aiModel: 'qwen2.5-coder',
      aiApiKey: 'sk-secret-1234567890',
    });
    assert.equal(updated.hasApiKey, true);
    assert.equal(updated.aiApiKey, undefined);
    assert.equal(updated.byokReady, true);

    const mockTurn = {
      turnKey: 'turn-1',
      turnIndex: 1,
      userPrompt: '抽出公共请求函数',
      assistantSummary: '抽离了 fetchJson。',
      files: [{ relPath: 'lib/net.mjs', action: 'edit', addedLines: 12, removedLines: 8, diffPreview: '+export function fetchJson() {}' }],
      totalAdded: 12,
      totalRemoved: 8,
      staticAnalysis: { status: 'good', cohesionScore: 90, restraintScore: 92, cohesionNote: '好', restraintNote: '克制', findings: [] },
    };

    const fallback = buildLocalFallbackReview(mockTurn);
    assert.ok(fallback.headline.length > 0);

    const normalized = normalizeReviewPayload({
      headline: '抽离公共网络请求函数',
      summary: '合并重复 fetch 代码。',
      craftVerdict: { status: 'good', cohesionScore: 140, restraintScore: -10 },
      findings: [{ axis: 'duplication', severity: 'low', title: '小建议', file: 'lib/net.mjs' }],
    }, mockTurn);
    assert.equal(normalized.craftVerdict.cohesionScore, 100);
    assert.equal(normalized.craftVerdict.restraintScore, 0);

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          message: {
            content: '```json\n{"headline":"精简网络层","summary":"去除了重复错误处理。","craftVerdict":{"status":"good","cohesionScore":92,"restraintScore":95,"cohesionNote":"复用良好","restraintNote":"没有多余包装"},"changeHighlights":[{"title":"统一请求函数","why":"消除三处重复","files":["lib/net.mjs"]}],"fileNotes":{"lib/net.mjs":"新增 fetchJson"},"findings":[]}\n```',
          },
        }],
      }),
    });

    const aiRes = await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: fakeFetch,
    });
    assert.equal(aiRes.headline, '精简网络层');
    assert.equal(aiRes.craftVerdict.restraintScore, 95);

    // Switching endpoint origin without supplying a new key must clear old API key (P1 #2)
    const switched = store.update({ aiProvider: 'gemini', aiBaseUrl: '' });
    assert.equal(switched.hasApiKey, false);
    assert.equal(switched.apiKeyClearedDueToEndpointChange, true);

    // Gemini key must travel via x-goog-api-key header, NOT URL query string (P2 #8)
    let capturedUrl = '';
    let capturedHeaders = {};
    store.update({ aiProvider: 'gemini', aiApiKey: 'gem-secret-key' });
    await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: async (url, opts) => {
        capturedUrl = String(url);
        capturedHeaders = opts.headers;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: JSON.stringify({ headline: 'ok', summary: 'ok' }) }] } }],
          }),
        };
      },
    });
    assert.ok(!capturedUrl.includes('gem-secret-key'), 'Gemini API key must not be in URL');
    assert.equal(capturedHeaders['x-goog-api-key'], 'gem-secret-key');

    // OpenAI baseUrl already ending in /chat/completions must not double-append (P2 #8)
    store.update({ aiProvider: 'openai', aiBaseUrl: 'http://127.0.0.1:11434/v1/chat/completions', aiApiKey: 'local-key' });
    await requestByokReview({
      turn: mockTurn,
      settings: store.get(),
      fetchImpl: async (url) => {
        capturedUrl = String(url);
        return fakeFetch();
      },
    });
    assert.equal(capturedUrl, 'http://127.0.0.1:11434/v1/chat/completions');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 installer refuses unsafe targets and installs cleanly into safe target', () => {
  const dir = makeTempDir('vibecraft-inst-');
  try {
    assert.throws(() => assertSafeTargetDir(PLUGIN_ROOT), /source repository/i);
    assert.throws(() => assertSafeTargetDir(join(PLUGIN_ROOT, '..')), /source repository/i);

    const foreign = join(dir, 'foreign-dir');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'notes.txt'), 'keep me');
    assert.throws(() => assertSafeTargetDir(foreign), /unrecognized non-empty directory/i);

    const safeTarget = join(dir, 'plugins', 'vibecraft');
    const msg = runInstaller({ argv: [], targetDir: safeTarget });
    assert.match(msg, /Installed VibeCraft/);
    const unMsg = runInstaller({ argv: ['--uninstall'], targetDir: safeTarget });
    assert.match(unMsg, /Uninstalled VibeCraft/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1/P2 craft-analyzer ignores untouched legacy functions, chained calls, and multi-impl abstractions', () => {
  const dir = makeTempDir('vibecraft-craft-');
  try {
    assert.equal(isAnalyzableCodeFile('src/app.ts'), true);
    assert.equal(isAnalyzableCodeFile('README.md'), false);
    assert.equal(isAnalyzableCodeFile('tests/app.test.mjs'), false);

    // File with an untouched 85-line legacy function + a 1-line comment edit at top
    const legacyLines = [
      '// touched comment line',
      'export function legacyBig() {',
      ...Array.from({ length: 82 }, (_, i) => `  const v${i} = ${i};`),
      '  return v0;',
      '}',
      'export function formatCell(v) {',
      '  return String(v).replace(/a/g, "b").trim();',
      '}',
      'abstract class BaseAdapter {}',
      'class FooAdapter extends BaseAdapter {}',
      'class BarAdapter extends BaseAdapter {}',
    ];
    const file = join(dir, 'sample.js');
    writeFileSync(file, legacyLines.join('\n') + '\n');

    const analysis = analyzeTurnCraft({
      workspaceRoot: dir,
      preferRecordedDiff: true,
      files: [{
        path: file,
        relPath: 'sample.js',
        action: 'edit',
        addedLines: 1,
        removedLines: 0,
        diffPreview: '@@ -1,1 +1,1 @@\n+// touched comment line',
        snippets: [{ targetSnippet: '', replacementSnippet: '// touched comment line' }],
      }],
    });

    assert.equal(analysis.findings.some((f) => f.title === '函数过长或嵌套过深'), false, 'untouched legacy function must not be penalized');
    assert.equal(analysis.findings.some((f) => f.title === '仅转发调用的包装函数'), false, 'chained call must not trigger wrapper warning');
    assert.equal(analysis.findings.some((f) => f.title === '抽象层缺少多个具体实现'), false, 'multi-impl abstraction must not trigger warning');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 failed edits do not resurrect from transcript and invalid turnKey is rejected', () => {
  const dir = makeTempDir('vibecraft-store-');
  const convId = '22222222-3333-4444-5555-666666666666';
  const appData = join(dir, 'appdata');
  const brainDir = join(appData, 'brain', convId);
  const logsDir = join(brainDir, '.system_generated', 'logs');
  const repoDir = join(dir, 'repo');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  try {
    const env = { ...process.env, ANTIGRAVITY_APP_DATA_DIR: appData, PLUGIN_DATA: join(appData, 'plugin_data', 'vibecraft') };
    const transcriptFile = join(logsDir, 'transcript.jsonl');
    writeFileSync(transcriptFile, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-12T01:00:00Z', content: '<USER_REQUEST>改一个不存在的块</USER_REQUEST>' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-12T01:00:05Z',
        content: '编辑失败了',
        tool_calls: [{ name: 'edit_file', args: { Path: join(repoDir, 'ghost.js'), Target: 'old\n', Replacement: 'new\n'.repeat(10) } }],
      }),
    ].join('\n') + '\n');

    // Hook observed that this edit FAILED
    recordHookEdit({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      cwd: repoDir,
      lastUserInput: '改一个不存在的块',
      error: 'Target text not found',
      toolCall: { name: 'edit_file', args: { Path: join(repoDir, 'ghost.js'), Target: 'old\n', Replacement: 'new\n'.repeat(10) } },
      env,
    });

    const timeline = loadConversationTimeline({ conversationId: convId, workspaceRoot: repoDir, artifactDirectoryPath: brainDir, env });
    assert.equal(timeline.turns.length, 1);
    assert.equal(timeline.turns[0].files.length, 0, 'failed edit must not resurrect from transcript');

    assert.throws(() => saveTurnReview({
      conversationId: convId,
      artifactDirectoryPath: brainDir,
      turnKey: 'turn-999',
      review: { headline: 'invalid' },
      env,
    }), (err) => err.status === 404);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit regression: edit_file Edits[], dryRun apply_edits, --link uninstall, regex comments, and hook-mode line scoping', () => {
  // 1. edit_file Edits[] & apply_edits dryRun / JSON string edits
  const multi = extractToolEdits({
    name: 'edit_file',
    args: {
      Path: '/repo/src/m.js',
      Edits: [
        { Target: 'a = 1;\n', Replacement: 'a = 2;\n' },
        { Target: 'b = 1;\n', Replacement: 'b = 2;\n' },
      ],
    },
  }, '/repo');
  assert.equal(multi.length, 2);
  assert.equal(isEditToolCall({ name: 'mcp_agy-fast_fast_apply_edits', args: { dryRun: true, edits: [] } }), false);
  assert.deepEqual(extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: { dryRun: true, edits: [{ path: 'src/a.js', create: 'x' }] },
  }, '/repo'), []);
  const strEdits = extractToolEdits({
    name: 'mcp_agy-fast_fast_apply_edits',
    args: { edits: JSON.stringify([{ path: 'src/s.js', create: 'export const s = 1;\n' }]) },
  }, '/repo');
  assert.equal(strEdits.length, 1);

  // 2. isPathInside handles ..tmp prefix cleanly & --link can uninstall/reinstall
  const dir = makeTempDir('vibecraft-audit-');
  try {
    const repo = join(dir, 'repo');
    const home = join(dir, 'home');
    const target = join(home, '.gemini', 'config', 'plugins', 'vibecraft');
    mkdirSync(repo, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(repo, 'plugin.json'), JSON.stringify({ name: 'vibecraft', version: '0.2.0' }));
    assert.equal(isPathInside(repo, join(repo, '..tmp')), true);
    assert.throws(() => assertSafeTargetDir(join(repo, '..tmp'), { repoRoot: repo, home }), /source repository/);

    if (process.platform !== 'win32') {
      assert.match(runInstaller({ argv: ['--link'], targetDir: target, repoRoot: repo, home }), /Linked/);
      assert.match(runInstaller({ argv: ['--link'], targetDir: target, repoRoot: repo, home }), /Linked/);
      assert.match(runInstaller({ argv: ['--uninstall'], targetDir: target, repoRoot: repo, home }), /Uninstalled/);
    }

    // 3. Hook-mode diff without @@ header locates snippet lines & skips untouched legacy functions + regex literals
    const codeFile = join(repo, 'regex.js');
    const legacyLines = [
      'export function legacyGiant(x) {',
      '  const urlRe = /^file:\\/\\//i;',
      '  const slashRe = /(?![/*])/;',
      ...Array.from({ length: 80 }, (_, idx) => `  const v${idx} = x + ${idx};`),
      '  return v0;',
      '}',
      'export function smallEdited(y) {',
      '  const updated = y + 42;',
      '  return updated;',
      '}',
    ];
    writeFileSync(codeFile, legacyLines.join('\n') + '\n');
    const scoped = analyzeTurnCraft({
      workspaceRoot: repo,
      preferRecordedDiff: true,
      files: [{
        path: codeFile,
        relPath: 'regex.js',
        action: 'edit',
        addedLines: 2,
        removedLines: 1,
        diffPreview: '-  return y;\n+  const updated = y + 42;\n+  return updated;\n+}',
        snippets: [{ targetSnippet: '  return y;', replacementSnippet: '  const updated = y + 42;\n  return updated;' }],
      }],
    });
    assert.equal(scoped.findings.length, 0, 'untouched giant legacy function with regex literals must not be blamed');

    // Pure deletion edit should not blame whole file
    const delOnly = analyzeTurnCraft({
      workspaceRoot: repo,
      preferRecordedDiff: true,
      files: [{
        path: codeFile,
        relPath: 'regex.js',
        action: 'edit',
        addedLines: 0,
        removedLines: 2,
        diffPreview: '-  const dead = 1;',
        snippets: [{ targetSnippet: '  const dead = 1;', replacementSnippet: '' }],
      }],
    });
    assert.equal(delOnly.findings.length, 0, 'pure deletion must not flag untouched functions');

    // 4. validateBaseUrl rejects query/hash consistently
    assert.throws(() => validateBaseUrl('https://api.openai.com/v1?key=abc'), /查询参数/);
    assert.throws(() => validateBaseUrl('https://api.openai.com/v1#frag'), /锚点/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('craft-analyzer expanded rules detect diverse smells and prevent one rule from crowding out others', () => {
  const dir = makeTempDir('vibecraft-rules-');
  try {
    const sample = join(dir, 'smells.js');
    writeFileSync(sample, [
      'export async function loadData(a, b, c, d, e, f) {',
      '  const raw = readFileSync(a, "utf8");',
      '  const msg1 = "https://api.example.com/v1/orders";',
      '  const msg2 = "https://api.example.com/v1/orders";',
      '  const msg3 = "https://api.example.com/v1/orders";',
      '  try { JSON.parse(raw); } catch (err) {}',
      '  el.innerHTML = raw;',
      '  const label = a ? (b ? "x" : "y") : "z";',
      '  if (a && b && c && d && e) return label;',
      '  if (a === 1) return msg1;',
      '  else if (a === 2) return msg2;',
      '  else if (a === 3) return msg3;',
      '  else if (a === 4) return "d";',
      '  else if (a === 5) return "e";',
      '  // TODO: clean up later',
      '}',
      'export class StatelessHelper {',
      '  format(x) { return String(x).trim(); }',
      '}',
    ].join('\n') + '\n');

    const res = analyzeTurnCraft({
      workspaceRoot: dir,
      files: [{ path: sample, relPath: 'smells.js', action: 'create', addedLines: 19, removedLines: 0 }],
    });
    const titles = new Set(res.findings.map(f => f.title));
    assert.ok(titles.has('函数位置参数过多'), `missing param count rule: ${[...titles]}`);
    assert.ok(titles.has('异步函数中混用同步阻塞调用'), `missing async sync-io rule: ${[...titles]}`);
    assert.ok(titles.has('空 catch 块静默吞掉异常'), `missing empty catch rule: ${[...titles]}`);
    assert.ok(titles.has('高危动态执行或原生 HTML 注入'), `missing innerHTML rule: ${[...titles]}`);
    assert.ok(titles.has('长条件分支链'), `missing else-if chain rule: ${[...titles]}`);
    assert.ok(titles.has('重复硬编码字面量'), `missing duplicate literal rule: ${[...titles]}`);
    assert.ok(titles.has('无状态单方法空壳类'), `missing stateless wrapper class rule: ${[...titles]}`);
    assert.ok(titles.has('存在未收口的 TODO / FIXME 标记'), `missing TODO rule: ${[...titles]}`);
    assert.ok(titles.has('单行条件判断过于复杂') || titles.has('嵌套三元表达式影响可读性'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
