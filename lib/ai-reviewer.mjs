import { DEFAULT_PROVIDER_URLS, isLoopbackBaseUrl, validateBaseUrl } from './settings.mjs';

const defaultModels = {
  openai: 'gpt-4o-mini',
  gemini: 'gemini-2.5-flash',
  anthropic: 'claude-3-5-haiku-latest',
};
const statuses = ['good', 'watch', 'refactor'];
const axes = ['duplication', 'overengineering', 'readability'];
const severities = ['high', 'medium', 'low'];
const sources = ['static', 'ai', 'agent', 'local', 'byok'];
const list = value => Array.isArray(value) ? value : [];
const str = (value, fallback = '', max = 4000) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : fallback;
const choice = (value, options, fallback) => options.includes(value) ? value : fallback;

function score(value, fallback) {
  const number = typeof value === 'number' || typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : fallback;
}

function verdict(raw, fallback = {}) {
  return {
    status: choice(raw?.status, statuses, choice(fallback.status, statuses, 'good')),
    cohesionScore: score(raw?.cohesionScore, score(fallback.cohesionScore, 100)),
    restraintScore: score(raw?.restraintScore, score(fallback.restraintScore, 100)),
    cohesionNote: str(raw?.cohesionNote, str(fallback.cohesionNote, '当前记录中未发现明显的重复或结构复杂度问题。')),
    restraintNote: str(raw?.restraintNote, str(fallback.restraintNote, '当前记录中未发现明显的多余抽象。')),
  };
}

function formatLines(value) {
  if (typeof value === 'string') return value.trim().slice(0, 64);
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (Array.isArray(value)) {
    const nums = value.filter(line => Number.isSafeInteger(line) && line > 0).slice(0, 2);
    if (!nums.length) return '';
    return nums.length === 2 && nums[0] !== nums[1] ? `${nums[0]}-${nums[1]}` : String(nums[0]);
  }
  return '';
}

function normalizeFindings(items, source) {
  return list(items).filter(item => item && typeof item === 'object' && str(item.title)).slice(0, 12).map((item, i) => ({
    id: str(item.id, `finding-${i + 1}`, 100),
    axis: choice(item.axis, axes, 'readability'),
    severity: choice(item.severity, severities, 'low'),
    title: str(item.title, '', 200),
    file: str(item.file, '', 1000),
    lines: formatLines(item.lines),
    explanation: str(item.explanation),
    suggestion: str(item.suggestion),
    refactorPrompt: str(item.refactorPrompt),
    source: choice(item.source, sources, source),
  }));
}

function normalizeHighlights(items) {
  const out = [];
  for (const item of list(items).slice(0, 12)) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ title: item.trim().slice(0, 120), why: '', files: [] });
    } else if (item && typeof item === 'object') {
      const title = str(item.title, '', 160);
      const why = str(item.why ?? item.description, '', 600);
      const files = list(item.files).map(f => str(f, '', 260)).filter(Boolean).slice(0, 8);
      if (title || why) out.push({ title: title || '改动要点', why, files });
    }
  }
  return out;
}

function normalizeFileNotes(raw) {
  const notes = {};
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 40)) {
      const file = str(item?.file ?? item?.path, '', 1000);
      const note = str(item?.note ?? item?.summary, '', 600);
      if (file && note) notes[file] = note;
    }
    return notes;
  }
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw).slice(0, 40)) {
      const file = str(k, '', 1000);
      const note = str(v, '', 600);
      if (file && note) notes[file] = note;
    }
  }
  return notes;
}

export function buildLocalFallbackReview(turn) {
  const files = list(turn?.files);
  const analysis = turn?.staticAnalysis;
  const craftVerdict = verdict(analysis);
  const findings = normalizeFindings(analysis?.findings, 'static');
  const added = turn?.totalAdded ?? files.reduce((sum, file) => sum + (file.addedLines ?? 0), 0);
  const removed = turn?.totalRemoved ?? files.reduce((sum, file) => sum + (file.removedLines ?? 0), 0);
  const labels = { good: '改动结构清晰', watch: '改动中有值得检查的结构', refactor: '改动中有建议重构的代码' };
  const fileNotes = {};
  for (const file of files.slice(0, 30)) {
    const key = str(file.relPath || file.path);
    if (key) {
      fileNotes[key] = `${file.action === 'create' ? '新建文件' : '修改文件'}，+${file.addedLines ?? 0} / -${file.removedLines ?? 0} 行。`;
    }
  }
  const summaryParts = [
    `本轮涉及 ${files.length} 个文件（+${added} / -${removed} 行），静态体检发现 ${findings.length} 项关注点。`,
    str(turn?.assistantSummary, '', 240),
  ].filter(Boolean);
  return {
    turnKey: str(turn?.turnKey),
    headline: files.length ? labels[craftVerdict.status] : '本轮没有记录到文件改动',
    summary: summaryParts.join(' '),
    craftVerdict,
    changeHighlights: files.slice(0, 8).map(file => ({
      title: file.relPath || file.path || '改动文件',
      why: `${file.action === 'create' ? '新建' : '编辑'}，新增 ${file.addedLines ?? 0} 行，移除 ${file.removedLines ?? 0} 行。`,
      files: [file.relPath || file.path].filter(Boolean),
    })),
    fileNotes,
    findings,
  };
}

export function normalizeReviewPayload(raw, turn) {
  const fallback = buildLocalFallbackReview(turn);
  const highlights = normalizeHighlights(raw?.changeHighlights);
  const fileNotes = normalizeFileNotes(raw?.fileNotes);
  return {
    turnKey: fallback.turnKey || str(raw?.turnKey, '', 100),
    headline: str(raw?.headline, fallback.headline, 200),
    summary: str(raw?.summary, fallback.summary),
    craftVerdict: verdict(raw?.craftVerdict, fallback.craftVerdict),
    changeHighlights: highlights.length ? highlights : fallback.changeHighlights,
    fileNotes: Object.keys(fileNotes).length ? fileNotes : fallback.fileNotes,
    findings: Array.isArray(raw?.findings) ? normalizeFindings(raw.findings, 'ai') : fallback.findings,
  };
}

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function diffContext(turn) {
  const limit = 18 * 1024;
  let context = '';
  let remaining = limit;
  for (const file of list(turn?.staticAnalysis?.enrichedFiles ?? turn?.files)) {
    const diff = file?.diffPreview || list(file?.snippets).map(snippet => `${snippet?.targetSnippet ?? ''}\n${snippet?.replacementSnippet ?? ''}`).join('\n');
    const bytes = Buffer.from(`${file?.relPath || file?.path || '文件'}\n${diff}\n\n`);
    if (bytes.length <= remaining) {
      context += bytes.toString('utf8');
      remaining -= bytes.length;
    } else {
      while (remaining > 0 && (bytes[remaining] & 0xc0) === 0x80) remaining -= 1;
      context += bytes.subarray(0, remaining).toString('utf8');
      break;
    }
  }
  return context;
}

const instructions = '用通俗易懂的中文评审代码改动，重点检查两轴：1) 重复堆积或巨型函数（duplication）；2) 过度设计或多余框架抽象（overengineering）。仅返回 JSON 对象，字段：turnKey、headline（一句话总结）、summary（2-4句白话解释）、craftVerdict（{status: good|watch|refactor, cohesionScore: 0-100, restraintScore: 0-100, cohesionNote, restraintNote}）、changeHighlights（[{title, why, files}]）、fileNotes（{"文件路径": "一句话说明"}）、findings（[{id, axis: duplication|overengineering|readability, severity: high|medium|low, title, file, lines: "起止行号", explanation, suggestion, refactorPrompt, source: "ai"}]）。只报告有真实代码证据的问题。';

export async function requestByokReview({ turn, settings, fetchImpl = globalThis.fetch, timeoutMs = 45000 } = {}) {
  const provider = settings?.aiProvider || 'openai';
  if (!Object.hasOwn(DEFAULT_PROVIDER_URLS, provider)) throw failure(400, 'INVALID_PROVIDER', '评审服务提供商无效。');
  const defaultBase = DEFAULT_PROVIDER_URLS[provider];
  const defaultModel = defaultModels[provider];
  const configuredBase = str(settings?.aiBaseUrl, defaultBase);
  let base;
  try {
    const validated = validateBaseUrl(configuredBase);
    if (validated === false || validated?.ok === false || validated?.valid === false) throw new Error();
    const url = new URL(configuredBase);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    base = url.href.replace(/\/+$/, '');
  } catch {
    throw failure(400, 'INVALID_BASE_URL', '评审服务地址无效。');
  }
  const key = str(settings?.aiApiKey);
  if (!key && !isLoopbackBaseUrl(base)) throw failure(400, 'API_KEY_REQUIRED', '请输入评审服务的 API 密钥。');
  const model = str(settings?.aiModel, defaultModel);
  const prompt = `轮次 ${str(turn?.turnKey)}\n用户请求\n${str(turn?.userPrompt)}\n助手摘要\n${str(turn?.assistantSummary)}\n文件改动\n${diffContext(turn)}`;
  const headers = { 'Content-Type': 'application/json' };
  let url;
  let body;
  if (provider === 'gemini') {
    url = `${base}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`;
    if (key) headers['x-goog-api-key'] = key;
    body = { systemInstruction: { parts: [{ text: instructions }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } };
  } else if (provider === 'anthropic') {
    url = base.endsWith('/messages') ? base : `${base}/messages`;
    headers['anthropic-version'] = '2023-06-01';
    if (key) headers['x-api-key'] = key;
    body = { model, max_tokens: 4096, system: instructions, messages: [{ role: 'user', content: prompt }] };
  } else {
    url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    if (key) headers.Authorization = `Bearer ${key}`;
    body = { model, messages: [{ role: 'system', content: instructions }, { role: 'user', content: prompt }] };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetchImpl(String(url), { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal, redirect: 'error' });
    } catch {
      if (controller.signal.aborted) throw failure(504, 'AI_TIMEOUT', '评审服务请求超时。');
      throw failure(502, 'AI_REQUEST_FAILED', '无法连接评审服务。');
    }
    if (!response.ok) throw failure(response.status || 502, 'AI_HTTP_ERROR', `评审服务返回 HTTP ${response.status || 502}。`);
    try {
      const data = await response.json();
      const content = provider === 'gemini' ? data.candidates?.[0]?.content?.parts : provider === 'anthropic' ? data.content : data.choices?.[0]?.message?.content;
      const text = typeof content === 'string' ? content.trim() : list(content).map(part => str(part?.text, '', Infinity)).join('\n').trim();
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
        const candidate = (fenced ? fenced[1] : text).trim();
        const firstBrace = candidate.indexOf('{');
        const lastBrace = candidate.lastIndexOf('}');
        const jsonText = firstBrace >= 0 && lastBrace > firstBrace ? candidate.slice(firstBrace, lastBrace + 1) : candidate;
        payload = JSON.parse(jsonText);
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error();
      return normalizeReviewPayload(payload, turn);
    } catch {
      if (controller.signal.aborted) throw failure(504, 'AI_TIMEOUT', '评审服务请求超时。');
      throw failure(502, 'INVALID_AI_RESPONSE', '评审服务未返回可解析的 JSON 对象。');
    }
  } finally {
    clearTimeout(timer);
  }
}
