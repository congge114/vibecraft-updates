import { join } from 'node:path';
import { readJsonSafe, resolveSettingsDir, writeJsonAtomic } from './paths.mjs';

export const REVIEW_MODES = new Set(['auto-agent', 'manual', 'byok-silent']);
export const AI_PROVIDERS = new Set(['openai', 'gemini', 'anthropic']);

export const DEFAULT_SETTINGS = Object.freeze({
  reviewMode: 'manual',
  minChangedLinesForAuto: 6,
  syncArtifactCard: true,
  inlineSummaryCard: true,
  aiProvider: 'openai',
  aiBaseUrl: '',
  aiModel: '',
  aiApiKey: '',
  language: 'zh-CN',
});

export const DEFAULT_PROVIDER_URLS = Object.freeze({
  openai: 'https://api.openai.com/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta',
  anthropic: 'https://api.anthropic.com/v1',
});

function effectiveEndpointOrigin(provider, baseUrl) {
  const raw = String(baseUrl || DEFAULT_PROVIDER_URLS[provider] || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

export function maskSecret(secret) {
  const raw = String(secret ?? '').trim();
  if (!raw) return '';
  if (raw.length <= 8) return '••••';
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

export function validateBaseUrl(rawUrl) {
  const value = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!value) return '';
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    const err = new Error('AI 接口地址格式无效。');
    err.status = 400;
    err.code = 'INVALID_AI_URL';
    throw err;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    const err = new Error('AI 接口地址不能包含内嵌账号密码、查询参数或锚点。');
    err.status = 400;
    err.code = 'INVALID_AI_URL';
    throw err;
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    const err = new Error('AI 接口地址仅支持 HTTPS 或本机 loopback (localhost / 127.0.0.1)。');
    err.status = 400;
    err.code = 'INVALID_AI_URL';
    throw err;
  }
  return value;
}

function sanitizeLoaded(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const minLines = Number(src.minChangedLinesForAuto);
  return {
    reviewMode: REVIEW_MODES.has(src.reviewMode) ? src.reviewMode : DEFAULT_SETTINGS.reviewMode,
    minChangedLinesForAuto: Number.isFinite(minLines) && minLines >= 0 && minLines <= 500
      ? Math.round(minLines)
      : DEFAULT_SETTINGS.minChangedLinesForAuto,
    syncArtifactCard: typeof src.syncArtifactCard === 'boolean' ? src.syncArtifactCard : DEFAULT_SETTINGS.syncArtifactCard,
    inlineSummaryCard: typeof src.inlineSummaryCard === 'boolean' ? src.inlineSummaryCard : DEFAULT_SETTINGS.inlineSummaryCard,
    aiProvider: AI_PROVIDERS.has(src.aiProvider) ? src.aiProvider : DEFAULT_SETTINGS.aiProvider,
    aiBaseUrl: typeof src.aiBaseUrl === 'string' ? src.aiBaseUrl : '',
    aiModel: typeof src.aiModel === 'string' ? src.aiModel : '',
    aiApiKey: typeof src.aiApiKey === 'string' ? src.aiApiKey : '',
    language: typeof src.language === 'string' && src.language ? src.language : DEFAULT_SETTINGS.language,
  };
}

export function createSettingsStore({ settingsDir, env = process.env } = {}) {
  const dir = settingsDir || resolveSettingsDir(env);
  const settingsPath = join(dir, 'settings.json');

  function get() {
    return sanitizeLoaded(readJsonSafe(settingsPath, {}));
  }

  function getPublic() {
    const s = get();
    const { aiApiKey, ...rest } = s;
    return {
      ...rest,
      hasApiKey: Boolean(aiApiKey),
      aiApiKeyMasked: maskSecret(aiApiKey),
      byokReady: Boolean(aiApiKey || isLoopbackBaseUrl(s.aiBaseUrl)),
    };
  }

  function update(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('Settings patch must be a JSON object.');
      err.status = 400;
      throw err;
    }
    const prev = get();
    const next = { ...prev };

    if (Object.hasOwn(patch, 'reviewMode')) {
      if (!REVIEW_MODES.has(patch.reviewMode)) {
        const err = new Error(`Unsupported reviewMode: ${patch.reviewMode}`);
        err.status = 400;
        throw err;
      }
      next.reviewMode = patch.reviewMode;
    }
    if (Object.hasOwn(patch, 'minChangedLinesForAuto')) {
      const n = Number(patch.minChangedLinesForAuto);
      if (!Number.isFinite(n) || n < 0 || n > 500) {
        const err = new Error('minChangedLinesForAuto must be between 0 and 500.');
        err.status = 400;
        throw err;
      }
      next.minChangedLinesForAuto = Math.round(n);
    }
    if (Object.hasOwn(patch, 'syncArtifactCard') && typeof patch.syncArtifactCard === 'boolean') {
      next.syncArtifactCard = patch.syncArtifactCard;
    }
    if (Object.hasOwn(patch, 'inlineSummaryCard') && typeof patch.inlineSummaryCard === 'boolean') {
      next.inlineSummaryCard = patch.inlineSummaryCard;
    }
    if (Object.hasOwn(patch, 'aiProvider')) {
      if (!AI_PROVIDERS.has(patch.aiProvider)) {
        const err = new Error(`Unsupported aiProvider: ${patch.aiProvider}`);
        err.status = 400;
        throw err;
      }
      next.aiProvider = patch.aiProvider;
    }
    if (Object.hasOwn(patch, 'aiBaseUrl')) {
      next.aiBaseUrl = validateBaseUrl(patch.aiBaseUrl);
    }
    if (Object.hasOwn(patch, 'aiModel') && typeof patch.aiModel === 'string') {
      next.aiModel = patch.aiModel.trim().slice(0, 128);
    }

    const endpointChanged =
      prev.aiProvider !== next.aiProvider ||
      effectiveEndpointOrigin(prev.aiProvider, prev.aiBaseUrl) !== effectiveEndpointOrigin(next.aiProvider, next.aiBaseUrl);
    const providedNewKey = Object.hasOwn(patch, 'aiApiKey') && typeof patch.aiApiKey === 'string' && patch.aiApiKey.trim().length > 0;
    let apiKeyClearedDueToEndpointChange = false;

    if (patch.clearApiKey === true) {
      next.aiApiKey = '';
    } else if (providedNewKey) {
      next.aiApiKey = patch.aiApiKey.trim();
    } else if (endpointChanged && prev.aiApiKey) {
      next.aiApiKey = '';
      apiKeyClearedDueToEndpointChange = true;
    }

    writeJsonAtomic(settingsPath, next, { mode: 0o600, restrictDir: true });
    return { ...getPublic(), apiKeyClearedDueToEndpointChange };
  }

  return { settingsPath, get, getPublic, update };
}

export function isLoopbackBaseUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
