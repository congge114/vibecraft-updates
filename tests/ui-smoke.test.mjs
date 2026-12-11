import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordHookEdit } from '../lib/review-store.mjs';
import { startStandaloneServer } from '../sidecars/turn-lens/main.mjs';
import { checkOverviewUpdate, installOverviewUpdate } from '../scripts/overview-updates.mjs';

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
    refs = `${otherCommit}\trefs/tags/v1.0.0-beta.1\n${commit}\trefs/tags/v0.10.0\n${otherCommit}\trefs/tags/v0.9.0\n`;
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
  } finally {
    rmSync(target, { recursive: true, force: true });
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
    assert.match(results[4].content[0].text, /当前会话/);
    assert.deepEqual(results[5]._meta.timeline.turns, []);
    assert.equal(results[6].isError, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
