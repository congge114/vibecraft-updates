import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PLUGIN_ID = 'vibecraft';
export const CONVERSATION_ID_RE = /^[0-9a-f-]{8,64}$/i;

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = dirname(__dirname);

function walkUpToParentOf(startPath, markerDirName) {
  if (!startPath) return '';
  let cur = normalize(startPath);
  for (;;) {
    if (basename(cur) === markerDirName) {
      return dirname(cur);
    }
    const parent = dirname(cur);
    if (parent === cur) return '';
    cur = parent;
  }
}

export function isValidConversationId(conversationId) {
  return typeof conversationId === 'string' && CONVERSATION_ID_RE.test(conversationId.trim());
}

export function resolveAppDataDirs(env = process.env) {
  const found = [];
  const pushUnique = (dir) => {
    if (!dir) return;
    const norm = normalize(dir);
    if (!found.includes(norm)) found.push(norm);
  };

  if (env.ANTIGRAVITY_APP_DATA_DIR) pushUnique(env.ANTIGRAVITY_APP_DATA_DIR);
  pushUnique(walkUpToParentOf(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'sidecar_data'));
  pushUnique(walkUpToParentOf(env.PLUGIN_DATA, 'plugin_data'));

  if (found.length > 0) {
    return found;
  }

  const geminiRoot = join(homedir(), '.gemini');
  const preferred = join(geminiRoot, 'antigravity');
  if (existsSync(join(preferred, 'brain'))) {
    pushUnique(preferred);
  }
  try {
    for (const entry of readdirSync(geminiRoot).sort()) {
      const candidate = join(geminiRoot, entry);
      if (existsSync(join(candidate, 'brain'))) {
        pushUnique(candidate);
      }
    }
  } catch {
    // Ignore missing ~/.gemini on fresh systems.
  }
  if (found.length === 0) {
    pushUnique(preferred);
  }
  return found;
}

export function resolvePrimaryAppDataDir(env = process.env) {
  return resolveAppDataDirs(env)[0] || join(homedir(), '.gemini', 'antigravity');
}

export function resolveSettingsDir(env = process.env) {
  if (env.VIBECRAFT_DATA_DIR) return normalize(env.VIBECRAFT_DATA_DIR);
  if (env.PLUGIN_DATA) return normalize(env.PLUGIN_DATA);
  return join(resolvePrimaryAppDataDir(env), 'plugin_data', PLUGIN_ID);
}

export function resolveBrainDir(conversationId, { artifactDirectoryPath = '', env = process.env } = {}) {
  if (artifactDirectoryPath && typeof artifactDirectoryPath === 'string') {
    return normalize(artifactDirectoryPath);
  }
  if (!isValidConversationId(conversationId)) return null;
  const cleanId = conversationId.trim();
  const dirs = resolveAppDataDirs(env);
  for (const appData of dirs) {
    const candidate = join(appData, 'brain', cleanId);
    if (existsSync(candidate)) return candidate;
  }
  return join(dirs[0] || resolvePrimaryAppDataDir(env), 'brain', cleanId);
}

export function resolveConversationStateDir(conversationId, opts = {}) {
  const brainDir = resolveBrainDir(conversationId, opts);
  return brainDir ? join(brainDir, '.vibecraft') : null;
}

export function resolveTranscriptPaths(conversationId, opts = {}) {
  if (opts.transcriptPath && typeof opts.transcriptPath === 'string') {
    const compact = normalize(opts.transcriptPath);
    const full = join(dirname(compact), 'transcript_full.jsonl');
    return { compact, full };
  }
  const brainDir = resolveBrainDir(conversationId, opts);
  if (!brainDir) return { compact: '', full: '' };
  const logsDir = join(brainDir, '.system_generated', 'logs');
  return {
    compact: join(logsDir, 'transcript.jsonl'),
    full: join(logsDir, 'transcript_full.jsonl'),
  };
}

export function uriToFsPath(uriOrPath) {
  const raw = String(uriOrPath ?? '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      return raw.replace(/^file:\/\//i, '');
    }
  }
  return raw;
}

export function fsPathToUri(fsPath) {
  const raw = String(fsPath ?? '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) return raw;
  try {
    return pathToFileURL(raw).href;
  } catch {
    return '';
  }
}

export function isPathInside(root, target, { allowEqual = false } = {}) {
  if (!root || !target) return false;
  const rel = relative(root, target);
  if (rel === '') return allowEqual;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function normalizeRelPath(filePath, workspaceRoot = '') {
  const raw = String(filePath ?? '').trim();
  if (!raw) return '';
  const cleaned = uriToFsPath(raw);
  if (workspaceRoot && isAbsolute(cleaned) && isAbsolute(workspaceRoot) && isPathInside(workspaceRoot, cleaned)) {
    return relative(workspaceRoot, cleaned).replace(/\\/g, '/');
  }
  return cleaned.replace(/\\/g, '/');
}

export function readJsonSafe(filePath, fallback = null) {
  if (!filePath) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function computeTurnEditSignature(turn) {
  const files = Array.isArray(turn?.files) ? turn.files : [];
  const parts = files
    .map((f) => `${f.relPath || f.path || ''}:${f.action || ''}:${f.editCount || 0}:${f.addedLines || 0}:${f.removedLines || 0}`)
    .sort();
  return `${turn?.turnKey || ''}|${turn?.totalAdded || 0}|${turn?.totalRemoved || 0}|${parts.join(',')}`;
}

function renameWithRetry(src, dest) {
  const attempts = process.platform === 'win32' ? 4 : 1;
  for (let i = 0; i < attempts; i += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      if (i === attempts - 1 || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (i + 1));
    }
  }
}

export function writeTextAtomic(filePath, content, { mode = 0o600, restrictDir = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: restrictDir ? 0o700 : 0o755 });
  if (restrictDir && process.platform !== 'win32') {
    try { chmodSync(dir, 0o700); } catch {}
  }
  const tmpPath = join(dir, `.${basename(filePath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    renameWithRetry(tmpPath, filePath);
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return filePath;
}

export function writeJsonAtomic(filePath, data, { mode = 0o600, restrictDir = false } = {}) {
  return writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode, restrictDir });
}
