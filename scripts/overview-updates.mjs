import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = 'https://github.com/congge114/vibecraft-updates.git';
const tagPattern = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const installedRoot = join(homedir(), '.gemini', 'config', 'plugins', 'vibecraft');

function compareVersions(left, right) {
  const a = left.match(tagPattern).slice(1).map(BigInt);
  const b = right.match(tagPattern).slice(1).map(BigInt);
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function checkedVersion(manifest) {
  if (manifest.name !== 'vibecraft' || !tagPattern.test(manifest.version)) {
    throw new Error('VibeCraft 插件清单中的名称或版本无效。');
  }
  return manifest.version;
}

async function installedVersion(target) {
  const path = join(target, 'plugin.json');
  try {
    if ((await lstat(target)).isSymbolicLink()) {
      throw new Error('当前插件通过开发软链接安装，请在源码目录更新。');
    }
    return checkedVersion(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function checkOverviewUpdate({ command = run, target = installedRoot } = {}) {
  const installed = await installedVersion(target);
  const { stdout } = await command('git', ['ls-remote', '--tags', '--refs', repository], { timeout: 12000 });
  const releases = [];
  for (const line of stdout.split('\n')) {
    const match = line.match(/^([0-9a-f]{40})\trefs\/tags\/(.+)$/);
    if (match && tagPattern.test(match[2])) releases.push({ commit: match[1], tag: match[2] });
  }
  const latest = releases.sort((a, b) => compareVersions(b.tag, a.tag))[0];
  if (!latest) return { message: '更新仓库还没有发布版本。' };
  if (installed && compareVersions(latest.tag, installed) <= 0) {
    return { message: `已是最新版本（v${installed.replace(/^v/, '')}）。` };
  }
  return { release: latest, message: `发现版本 ${latest.tag}。` };
}

export async function installOverviewUpdate(release, { command = run, target = installedRoot } = {}) {
  const installed = await installedVersion(target);
  if (installed && compareVersions(release.tag, installed) <= 0) return '已是最新版本。';

  const stage = await mkdtemp(join(tmpdir(), 'vibecraft-update-'));
  try {
    await command('git', ['clone', '--quiet', '--depth', '1', '--branch', release.tag, '--', repository, stage], { timeout: 45000 });
    const { stdout } = await command('git', ['-C', stage, 'rev-parse', `refs/tags/${release.tag}`], { timeout: 5000 });
    if (stdout.trim() !== release.commit) throw new Error('版本标签已变动，请重新检查更新。');
    const version = checkedVersion(JSON.parse(await readFile(join(stage, 'plugin.json'), 'utf8')));
    if (compareVersions(version, release.tag) !== 0) throw new Error('插件版本与发布标签不一致。');
    await command('agy', ['plugin', 'validate', stage, '--strict'], { timeout: 15000 });
    const current = await installedVersion(target);
    if (current && compareVersions(version, current) <= 0) return '已是最新版本。';
    await command('agy', ['plugin', 'install', stage], { timeout: 45000 });
    if (await installedVersion(target) !== version) throw new Error('安装后未检测到新版本，请在 Antigravity 中检查插件状态。');
    return `已安装 v${version.replace(/^v/, '')}。重启 Antigravity 后加载新版本。`;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
