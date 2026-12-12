#!/usr/bin/env node
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInside } from '../lib/paths.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, '..');
const PLUGIN_NAME = 'vibecraft';
const TARGET_ROOT = resolve(process.env.VIBECRAFT_INSTALL_DIR || join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME));

const INCLUDE_PATHS = [
  'plugin.json',
  'package.json',
  'hooks.json',
  'mcp_config.json',
  'LICENSE',
  'README.md',
  'assets',
  'skills',
  'agents',
  'rules',
  'lib',
  'scripts',
  'sidecars',
];

function canonical(p) {
  const abs = resolve(p);
  try { return realpathSync(abs); } catch {}
  const suffix = [];
  let cur = abs;
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    suffix.unshift(basename(cur));
    cur = parent;
    try { return join(realpathSync(cur), ...suffix); } catch {}
  }
}

function isSameOrAncestor(ancestor, descendant) {
  return isPathInside(ancestor, descendant, { allowEqual: true });
}

function isSymlink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function isRecognizedVibeCraftInstall(dir) {
  const manifestPath = join(dir, 'plugin.json');
  if (!existsSync(manifestPath)) return false;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return manifest?.name === PLUGIN_NAME;
  } catch {
    return false;
  }
}

export function assertSafeTargetDir(targetDir, { repoRoot = REPO_ROOT, home = homedir() } = {}) {
  const resolvedTarget = resolve(targetDir);
  const realRepo = canonical(repoRoot);
  const realHome = canonical(home);
  const rootPath = parse(resolvedTarget).root;
  const linkEntry = isSymlink(resolvedTarget);
  // For symlinks, check the link's own location (parent realpath + link name) rather than dereferencing its target,
  // so --link installs pointing to repoRoot can still be safely unlinked/reinstalled.
  const locationPath = linkEntry
    ? join(canonical(dirname(resolvedTarget)), basename(resolvedTarget))
    : canonical(resolvedTarget);

  if (resolvedTarget === rootPath || locationPath === parse(locationPath).root) {
    throw new Error(`Refusing to modify filesystem root: ${resolvedTarget}`);
  }
  if (resolvedTarget === resolve(home) || locationPath === realHome) {
    throw new Error(`Refusing to modify home directory: ${resolvedTarget}`);
  }
  // Reject installing onto or deleting the source repo itself, any ancestor of it, or any path inside it.
  if (isSameOrAncestor(locationPath, realRepo) || isSameOrAncestor(realRepo, locationPath)) {
    throw new Error(`Refusing unsafe target inside or containing source repository: ${resolvedTarget}`);
  }

  if (linkEntry) {
    return { resolvedTarget, kind: 'symlink' };
  }
  if (!existsSync(resolvedTarget)) {
    return { resolvedTarget, kind: 'absent' };
  }
  const entries = readdirSync(resolvedTarget);
  if (entries.length === 0) {
    return { resolvedTarget, kind: 'empty' };
  }
  if (!isRecognizedVibeCraftInstall(resolvedTarget)) {
    throw new Error(`Refusing to remove unrecognized non-empty directory (missing VibeCraft plugin.json): ${resolvedTarget}`);
  }
  return { resolvedTarget, kind: 'installed' };
}

function removeTargetSafely(targetDir, opts) {
  const info = assertSafeTargetDir(targetDir, opts);
  if (info.kind === 'absent') return false;
  if (info.kind === 'symlink') {
    unlinkSync(info.resolvedTarget);
    return true;
  }
  rmSync(info.resolvedTarget, { recursive: true, force: true });
  return true;
}

export function runInstaller({ argv = process.argv.slice(2), targetDir = TARGET_ROOT, repoRoot = REPO_ROOT, home = homedir() } = {}) {
  const args = new Set(argv);
  const isUninstall = args.has('--uninstall') || args.has('uninstall');
  const useSymlink = args.has('--link') || args.has('--symlink');

  if (isUninstall) {
    const removed = removeTargetSafely(targetDir, { repoRoot, home });
    return removed
      ? `Uninstalled VibeCraft from ${resolve(targetDir)}`
      : `VibeCraft is not installed at ${resolve(targetDir)}`;
  }

  const info = assertSafeTargetDir(targetDir, { repoRoot, home });
  mkdirSync(dirname(info.resolvedTarget), { recursive: true });
  removeTargetSafely(info.resolvedTarget, { repoRoot, home });

  if (useSymlink && process.platform !== 'win32') {
    symlinkSync(repoRoot, info.resolvedTarget, 'dir');
    return `Linked VibeCraft plugin: ${info.resolvedTarget} -> ${repoRoot}`;
  }

  mkdirSync(info.resolvedTarget, { recursive: true });
  for (const rel of INCLUDE_PATHS) {
    const src = join(repoRoot, rel);
    if (!existsSync(src)) continue;
    cpSync(src, join(info.resolvedTarget, rel), { recursive: true });
  }
  if (process.platform !== 'win32') {
    for (const exe of ['scripts/hook.mjs', 'scripts/vibecraft-cli.mjs', 'scripts/install.mjs', 'scripts/install.sh']) {
      const p = join(info.resolvedTarget, exe);
      if (existsSync(p)) {
        try { chmodSync(p, 0o755); } catch {}
      }
    }
  }
  return `Installed VibeCraft plugin to ${info.resolvedTarget}`;
}

const isDirectRun = process.argv[1] && canonical(fileURLToPath(import.meta.url)) === canonical(process.argv[1]);
if (isDirectRun) {
  try {
    console.log(runInstaller());
  } catch (err) {
    process.stderr.write(`[vibecraft install] ${err?.message || err}\n`);
    process.exit(1);
  }
}
