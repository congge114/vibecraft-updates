import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeTurnEditSignature,
  fsPathToUri,
  readJsonSafe,
  resolveBrainDir,
  resolveConversationStateDir,
  resolveTranscriptPaths,
  writeJsonAtomic,
  writeTextAtomic,
} from './paths.mjs';
import { buildLocalFallbackReview } from './ai-reviewer.mjs';
import { isAnalyzableCodeFile } from './craft-analyzer.mjs';
import { withConversationStateLock } from './review-store.mjs';

export const ARTIFACT_FILENAME = 'vibecraft-turn-review.md';

const STATUS_BADGE = {
  good: '🟢 结构健康',
  watch: '🟡 有可优化点',
  refactor: '🔴 建议重构',
};

const AXIS_LABEL = {
  duplication: '重复/封装',
  overengineering: '过度设计',
  readability: '可读性',
};

function clampScore(value, fallback = 100) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
}

function escapeTableCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function getEffectiveReview(turn) {
  return turn?.review || buildLocalFallbackReview(turn);
}

export function countProductionChangedLines(turn) {
  const files = Array.isArray(turn?.files) ? turn.files : [];
  let total = 0;
  for (const f of files) {
    if (!isAnalyzableCodeFile(f.relPath || f.path)) continue;
    total += (f.addedLines || 0) + (f.removedLines || 0);
  }
  return total;
}

export function renderInlineReviewMarkdown(turn, { artifactPath = '', includeSidecarLink = true } = {}) {
  if (!turn) return '';
  const review = getEffectiveReview(turn);
  const verdict = review.craftVerdict || turn.effectiveVerdict || turn.staticAnalysis || {};
  const status = STATUS_BADGE[verdict.status] || STATUS_BADGE.good;
  const cohesion = clampScore(verdict.cohesionScore);
  const restraint = clampScore(verdict.restraintScore);
  const isAi = Boolean(turn.review);
  const sourceLabel = isAi
    ? (turn.review.source === 'byok' ? '外置 AI 审查' : '内置审查子 Agent')
    : '静态即时体检';

  const fileCount = Array.isArray(turn.files) ? turn.files.length : 0;
  const lines = [
    `> **VibeCraft 第 ${turn.turnIndex} 轮改动解释** · ${status} · 复用封装 **${cohesion}**/100 · 简洁克制 **${restraint}**/100 · \`${sourceLabel}\``,
    `>`,
    `> **${review.headline || '本轮代码改动摘要'}**（${fileCount} 个文件，\`+${turn.totalAdded || 0} / -${turn.totalRemoved || 0}\`）`,
    `> ${String(review.summary || '').replace(/\r?\n+/g, ' ').trim()}`,
  ];

  const findings = Array.isArray(review.findings) ? review.findings : [];
  if (findings.length > 0) {
    lines.push('>');
    lines.push(`> **关注点（${findings.length} 项）**：`);
    for (const item of findings.slice(0, 3)) {
      const axis = AXIS_LABEL[item.axis] || '代码体检';
      const loc = item.file ? `\`${item.file}${item.lines ? `:${item.lines}` : ''}\`` : '';
      const tip = item.suggestion ? ` — ${item.suggestion}` : '';
      lines.push(`> - [${axis}] **${item.title}** ${loc}${tip}`.trimEnd());
    }
    if (findings.length > 3) {
      lines.push(`> - 其余 ${findings.length - 3} 项详见完整解释文档或右侧栏面板`);
    }
  } else {
    lines.push('>');
    lines.push('> 未检测到明显的重复堆积或过度设计问题。');
  }

  const links = [];
  if (artifactPath) {
    const uri = fsPathToUri(artifactPath);
    if (uri) links.push(`[完整解释文档](${uri})`);
  }
  if (includeSidecarLink) {
    links.push('[右侧栏交互面板](sidecar://vibecraft/turn-lens/)');
  }
  if (links.length > 0) {
    lines.push('>');
    lines.push(`> ${links.join(' · ')}`);
  }

  return lines.join('\n');
}

export function renderArtifactMarkdown(turn, allTurns = []) {
  const review = getEffectiveReview(turn);
  const verdict = review.craftVerdict || turn.effectiveVerdict || turn.staticAnalysis || {};
  const status = STATUS_BADGE[verdict.status] || STATUS_BADGE.good;
  const cohesion = clampScore(verdict.cohesionScore);
  const restraint = clampScore(verdict.restraintScore);
  const isAi = Boolean(turn.review);
  const sourceLabel = isAi
    ? (turn.review.source === 'byok' ? '外置 AI 审查' : '内置审查子 Agent')
    : '静态即时体检';

  const files = Array.isArray(turn.files) ? turn.files : [];
  const highlights = Array.isArray(review.changeHighlights) ? review.changeHighlights : [];
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const fileNotes = review.fileNotes && typeof review.fileNotes === 'object' ? review.fileNotes : {};

  const out = [
    `# VibeCraft 本轮改动解释（第 ${turn.turnIndex} 轮）`,
    '',
    `> **结论**：${status} · 来源：${sourceLabel} · 涉及 **${files.length}** 个文件（\`+${turn.totalAdded || 0} / -${turn.totalRemoved || 0}\`）`,
    '',
    `## ${review.headline || '本轮改动总结'}`,
    '',
    review.summary || '正在整理本轮改动摘要。',
    '',
  ];

  if (turn.userPrompt) {
    out.push(`> 对应诉求：${turn.userPrompt.replace(/\r?\n+/g, ' ').slice(0, 260)}`, '');
  }

  out.push(
    '## 双轴代码体检（防重复堆积 vs 防过度设计）',
    '',
    '| 维度 | 评分 | 结论 |',
    '| :--- | :---: | :--- |',
    `| 复用与封装（防粗暴复制粘贴） | **${cohesion} / 100** | ${escapeTableCell(verdict.cohesionNote)} |`,
    `| 简洁与克制（防乱造复杂框架） | **${restraint} / 100** | ${escapeTableCell(verdict.restraintNote)} |`,
    '',
  );

  if (highlights.length > 0) {
    out.push('## 本轮改动拆解', '');
    for (const h of highlights) {
      const related = Array.isArray(h.files) && h.files.length
        ? `（${h.files.map((f) => `\`${f}\``).join(', ')}）`
        : '';
      out.push(`- **${h.title || '改动要点'}**${related}：${h.why || ''}`);
    }
    out.push('');
  }

  out.push('## 发现的问题与重构建议', '');
  if (findings.length === 0) {
    out.push('未检测到明显的重复堆积或过度设计问题，本轮结构清晰克制。', '');
  } else {
    for (const item of findings) {
      const axis = AXIS_LABEL[item.axis] || '代码体检';
      const loc = item.file ? `\`${item.file}${item.lines ? `:${item.lines}` : ''}\`` : '';
      out.push(`### [${axis}] ${item.title} ${loc}`.trimEnd());
      if (item.explanation) out.push(`- **原因**：${item.explanation}`);
      if (item.suggestion) out.push(`- **建议**：${item.suggestion}`);
      if (item.refactorPrompt) out.push(`- **可直接发给 Agent 的重构指令**：\`${item.refactorPrompt.replace(/`/g, "'")}\``);
      out.push('');
    }
  }

  if (files.length > 0) {
    out.push('## 涉及文件与代码改动', '', '| 文件 | 操作 | 行数变动 | 说明 |', '| :--- | :---: | :---: | :--- |');
    for (const f of files) {
      const label = f.relPath || f.path || '未知文件';
      const link = f.uri ? `[${escapeTableCell(label)}](${f.uri})` : `\`${escapeTableCell(label)}\``;
      const note = fileNotes[f.relPath] || fileNotes[f.path] || '';
      out.push(`| ${link} | ${f.action === 'create' ? '新建' : '修改'} | \`+${f.addedLines || 0} / -${f.removedLines || 0}\` | ${escapeTableCell(note)} |`);
    }
    out.push('');

    for (const f of files.slice(0, 8)) {
      const label = f.relPath || f.path || '未知文件';
      const rawDiff = String(f.diffText || f.diffPreview || '').trim();
      if (!rawDiff) continue;
      const snippet = rawDiff.split('\n').slice(0, 60).join('\n').replace(/```/g, "'''");
      out.push(
        `<details>`,
        `<summary><code>${escapeTableCell(label)}</code>（+${f.addedLines || 0} / -${f.removedLines || 0}）</summary>`,
        '',
        '```diff',
        snippet,
        '```',
        '</details>',
        '',
      );
    }
  }

  const prevTurns = allTurns.filter((t) => t.turnKey !== turn.turnKey && Array.isArray(t.files) && t.files.length > 0).slice(-5).reverse();
  if (prevTurns.length > 0) {
    out.push('## 本会话历史改动轮次', '');
    for (const prev of prevTurns) {
      const r = getEffectiveReview(prev);
      const v = r.craftVerdict || prev.staticAnalysis || {};
      out.push(`- **第 ${prev.turnIndex} 轮**（${prev.files.length} 文件，\`+${prev.totalAdded || 0}/-${prev.totalRemoved || 0}\` · 复用 ${clampScore(v.cohesionScore)} / 克制 ${clampScore(v.restraintScore)}）：${r.headline}`);
    }
    out.push('');
  }

  out.push('---', '打开交互面板查看逐文件 Diff 或一键触发重构：[VibeCraft 改动解释](sidecar://vibecraft/turn-lens/)', '');
  return out.join('\n');
}

export function syncTurnReviewArtifact({
  conversationId = '',
  artifactDirectoryPath = '',
  turn,
  allTurns = [],
  env = process.env,
} = {}) {
  if (!turn || !Array.isArray(turn.files) || turn.files.length === 0) return null;
  const brainDir = resolveBrainDir(conversationId, { artifactDirectoryPath, env });
  if (!brainDir) return null;

  const artifactPath = join(brainDir, ARTIFACT_FILENAME);
  const metadataPath = `${artifactPath}.metadata.json`;
  const review = getEffectiveReview(turn);
  const verdict = review.craftVerdict || turn.effectiveVerdict || turn.staticAnalysis || {};
  const status = STATUS_BADGE[verdict.status] || STATUS_BADGE.good;
  const summary = `第 ${turn.turnIndex} 轮 · ${status}（复用 ${clampScore(verdict.cohesionScore)} / 克制 ${clampScore(verdict.restraintScore)}）· ${review.headline || '本轮代码改动解释'}`;

  const markdown = renderArtifactMarkdown(turn, allTurns);
  writeTextAtomic(artifactPath, markdown, { mode: 0o644, restrictDir: false });
  writeJsonAtomic(metadataPath, {
    summary: summary.slice(0, 240),
    updatedAt: new Date().toISOString(),
    userFacing: true,
  }, { mode: 0o644, restrictDir: false });

  return { artifactPath, metadataPath, summary };
}

export function isLatestTranscriptStepTerminal(transcriptPath, conversationId, opts = {}) {
  const paths = resolveTranscriptPaths(conversationId, { ...opts, transcriptPath });
  const target = paths.compact;
  if (!target || !existsSync(target)) return true;
  let fd;
  try {
    const size = statSync(target).size;
    if (size === 0) return false;
    const windowBytes = Math.min(size, 64 * 1024);
    const buf = Buffer.allocUnsafe(windowBytes);
    fd = openSync(target, 'r');
    const bytesRead = readSync(fd, buf, 0, windowBytes, size - windowBytes);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    const lines = raw.trim().split('\n');
    const floor = Math.max(0, lines.length - 40);
    for (let i = lines.length - 1; i >= floor; i -= 1) {
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      const type = entry?.type ?? entry?.step_type ?? entry?.stepType;
      if (type !== 'PLANNER_RESPONSE') continue;
      const calls = entry.tool_calls ?? entry.toolCalls;
      return !Array.isArray(calls) || calls.length === 0;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
  return false;
}

export function evaluateInlineCardInjection({
  conversationId = '',
  artifactDirectoryPath = '',
  transcriptPath = '',
  timeline,
  settings,
  artifactAvailable = true,
  env = process.env,
} = {}) {
  if (!settings?.inlineSummaryCard) return null;
  const turns = Array.isArray(timeline?.turns) ? timeline.turns : [];
  // Only inspect the CURRENT (latest) turn so pure Q&A turns never inject stale cards from earlier turns.
  const latest = turns.at(-1);
  if (!latest || !Array.isArray(latest.files) || latest.files.length === 0) return null;

  const stateDir = resolveConversationStateDir(conversationId, { artifactDirectoryPath, env });
  if (!stateDir) return null;
  const displayStatePath = join(stateDir, 'display-state.json');
  const brainDir = resolveBrainDir(conversationId, { artifactDirectoryPath, env });
  const artifactPath = brainDir && settings.syncArtifactCard && artifactAvailable
    ? join(brainDir, ARTIFACT_FILENAME)
    : '';

  return withConversationStateLock({ conversationId, artifactDirectoryPath, env }, () => {
    const displayState = readJsonSafe(displayStatePath, { version: 1, inlineShown: {} });
    const shown = displayState.inlineShown?.[latest.turnKey] || null;
    const sig = computeTurnEditSignature(latest);

    // Case A: fresh AI review saved for this turn -> show once immediately.
    if (latest.review?.updatedAt) {
      if (shown?.kind === 'ai' && shown.reviewUpdatedAt === latest.review.updatedAt) {
        return null;
      }
      const markdown = renderInlineReviewMarkdown(latest, { artifactPath });
      writeJsonAtomic(displayStatePath, {
        version: 1,
        inlineShown: {
          ...(displayState.inlineShown || {}),
          [latest.turnKey]: { kind: 'ai', reviewUpdatedAt: latest.review.updatedAt, signature: sig },
        },
      }, { restrictDir: true });
      return { markdown, turnKey: latest.turnKey, kind: 'ai' };
    }

    // Case B: no AI review yet -> wait until current turn reaches terminal response (no pending tool calls).
    const isTerminal = isLatestTranscriptStepTerminal(transcriptPath, conversationId, { artifactDirectoryPath, env });
    if (!isTerminal) return null;

    // In auto-agent mode, defer static card ONLY before Stop has run for a confirmed production-code edit
    // that meets the threshold; once finalizedAt exists (Stop already ran without saving AI review), allow static fallback.
    const prodLines = countProductionChangedLines(latest);
    const willAutoAgentReview =
      settings.reviewMode === 'auto-agent' &&
      !latest.finalizedAt &&
      latest.editConfidence !== 'unconfirmed' &&
      prodLines >= (settings.minChangedLinesForAuto ?? 6);
    if (willAutoAgentReview) return null;

    if (shown && shown.signature === sig) return null;

    const markdown = renderInlineReviewMarkdown(latest, { artifactPath });
    writeJsonAtomic(displayStatePath, {
      version: 1,
      inlineShown: {
        ...(displayState.inlineShown || {}),
        [latest.turnKey]: { kind: 'static', signature: sig },
      },
    }, { restrictDir: true });
    return { markdown, turnKey: latest.turnKey, kind: 'static' };
  });
}
