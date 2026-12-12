import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fsPathToUri, normalizeRelPath, uriToFsPath } from './paths.mjs';

export function cleanUserText(raw) {
  if (typeof raw !== 'string') return '';
  const request = raw.match(/<USER_REQUEST\b[^>]*>([\s\S]*?)<\/USER_REQUEST>/i);
  const text = (request ? request[1] : raw.replace(
    /<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*?<\/\1>/gi, '',
  )).trim();
  return /^(?:\/(?:compact|clear|reset)\s*)+$/i.test(text) ? '' : text;
}

function asObject(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
}

function lineArray(text) {
  return text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
}

function makeEdit(file, target, replacement, action, workspaceRoot, cwd) {
  if (typeof file !== 'string' || !file.trim() || file.includes('\0')) return null;
  const filePath = file.startsWith('file:') ? uriToFsPath(file) : file;
  if (!filePath) return null;
  const path = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot || '.', cwd || '.', filePath);
  const targetSnippet = typeof target === 'string' ? target : '';
  const replacementSnippet = typeof replacement === 'string' ? replacement : '';
  if (action === 'edit' && targetSnippet === replacementSnippet) return null;
  const removed = lineArray(targetSnippet);
  const added = lineArray(replacementSnippet);
  return {
    path,
    relPath: normalizeRelPath(path, workspaceRoot),
    action,
    addedLines: added.length,
    removedLines: removed.length,
    diffPreview: [...removed.slice(0, 100).map(line => `-${line}`), ...added.slice(0, 100).map(line => `+${line}`)].join('\n').slice(0, 12000),
    targetSnippet,
    replacementSnippet,
  };
}

export function isEditToolCall(toolCall) {
  const call = asObject(toolCall);
  const name = call.name ?? call.tool_name ?? call.toolName ?? call.function?.name;
  let args = asObject(call.arguments ?? call.args ?? call.input ?? call.parameters ?? call.function?.arguments);
  if (name === 'call_mcp_tool') {
    if (!String(args.ToolName ?? args.toolName ?? '').includes('apply_edits')) return false;
    args = asObject(args.Arguments ?? args.arguments ?? args.ToolArguments ?? args.toolArguments ?? args);
    return args.dryRun !== true;
  }
  if (name === 'mcp_agy-fast_fast_apply_edits') return args.dryRun !== true;
  return ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(name);
}

export function extractToolEdits(toolCall, workspaceRoot) {
  try {
    const call = asObject(toolCall);
    const name = call.name ?? call.tool_name ?? call.toolName ?? call.function?.name;
    let args = asObject(call.arguments ?? call.args ?? call.input ?? call.parameters ?? call.function?.arguments);
    const edit = (file, target, replacement, action = 'edit', cwd) => makeEdit(file, target, replacement, action, workspaceRoot, cwd);
    switch (name) {
      case 'edit_file':
        if (Array.isArray(args.Edits) && args.Edits.length) {
          return args.Edits.flatMap(chunk => {
            const { Target, Replacement } = asObject(chunk);
            return [edit(args.Path, Target, Replacement)].filter(Boolean);
          });
        }
        return [edit(args.Path, args.Target, args.Replacement)].filter(Boolean);
      case 'write_file':
      case 'write_to_file': {
        const content = args.Content ?? args.CodeContent;
        const action = args.Overwrite === true || args.Append === true ? 'edit' : 'create';
        return typeof content === 'string' ? [edit(args.Path ?? args.TargetFile, '', content, action)].filter(Boolean) : [];
      }
      case 'replace_file_content': return [edit(args.TargetFile, args.TargetContent, args.ReplacementContent)].filter(Boolean);
      case 'multi_replace_file_content':
        return (Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : []).flatMap(chunk => {
          const { TargetContent, ReplacementContent } = asObject(chunk);
          return [edit(args.TargetFile, TargetContent, ReplacementContent)].filter(Boolean);
        });
      case 'call_mcp_tool':
        if (!String(args.ToolName ?? args.toolName ?? '').includes('apply_edits')) return [];
        args = asObject(args.Arguments ?? args.arguments ?? args.ToolArguments ?? args.toolArguments ?? args);
        break;
      case 'mcp_agy-fast_fast_apply_edits': break;
      default: return [];
    }
    if (args.dryRun === true) return [];
    let rawEdits = args.edits;
    if (typeof rawEdits === 'string') {
      try { rawEdits = JSON.parse(rawEdits); } catch { rawEdits = []; }
    }
    return (Array.isArray(rawEdits) ? rawEdits : []).flatMap(item => {
      const { path, create, hunks } = asObject(item);
      const cwd = typeof args.cwd === 'string' ? args.cwd : undefined;
      if (typeof create === 'string') {
        return [edit(path, '', create, 'create', cwd)].filter(Boolean);
      }
      const action = create === true ? 'create' : 'edit';
      const chunks = Array.isArray(hunks) && hunks.length ? hunks : create === true ? [{}] : [];
      return chunks.map(hunk => {
        const { target, replacement } = asObject(hunk);
        return edit(path, target, replacement, action, cwd);
      }).filter(Boolean);
    });
  } catch {
    return [];
  }
}

function* readEntries(path) {
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === 'object') yield entry;
    } catch { /* A transcript can end with a partially written line. */ }
  }
}

function entryText(value) {
  if (typeof value === 'string') return value;
  return Array.isArray(value) ? value.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n') : '';
}

export function parseTranscriptTurns(compactPath, { fullPath, workspaceRoot, maxTurns = 30 } = {}) {
  const turns = [];
  let stat;
  try { stat = statSync(compactPath); } catch { return { turns, mtimeMs: 0, size: 0 }; }
  let fullEntries;
  let turn;
  let files;
  let index = 0;
  const limit = Number.isFinite(maxTurns) ? Math.max(0, Math.floor(maxTurns)) : 30;
  try {
    for (const compact of readEntries(compactPath)) {
      const step = compact.step_index ?? compact.stepIndex ?? index;
      index += 1;
      let entry = compact;
      if (fullPath && compact.truncated_fields && (Array.isArray(compact.truncated_fields) ? compact.truncated_fields.length : true)) {
        if (!fullEntries) {
          fullEntries = new Map();
          try {
            if (statSync(fullPath).size <= 20 * 1024 * 1024) {
              for (const full of readEntries(fullPath)) {
                const fullStep = full.step_index ?? full.stepIndex;
                if (fullStep != null) fullEntries.set(String(fullStep), full);
              }
            }
          } catch { /* Compact entries remain usable without the full transcript. */ }
        }
        const full = fullEntries.get(String(step));
        if (full) entry = { ...compact, tool_calls: full.tool_calls ?? full.toolCalls ?? compact.tool_calls, content: full.content ?? compact.content };
      }
      const type = entry.type ?? entry.step_type ?? entry.stepType;
      const at = entry.timestamp ?? entry.created_at ?? entry.createdAt ?? null;
      if (type === 'USER_INPUT') {
        const userPrompt = cleanUserText(entryText(entry.content ?? entry.user_input ?? entry.text));
        if (!userPrompt) continue;
        const turnIndex = (turn?.turnIndex ?? 0) + 1;
        turn = { turnKey: `turn-${turnIndex}`, turnIndex, stepStart: step, stepEnd: step, createdAt: at, updatedAt: at, userPrompt, assistantSummary: '', files: [], totalAdded: 0, totalRemoved: 0, editStepCount: 0 };
        files = new Map();
        turns.push(turn);
        if (turns.length > limit) turns.shift();
      }
      if (!turn) continue;
      turn.stepEnd = step;
      turn.updatedAt = at ?? turn.updatedAt;
      if (type !== 'PLANNER_RESPONSE') continue;
      const summary = entryText(entry.content).trim();
      if (summary) turn.assistantSummary = summary;
      const calls = entry.tool_calls ?? entry.toolCalls;
      const edits = Array.isArray(calls) ? calls.flatMap(call => extractToolEdits(call, workspaceRoot)) : [];
      if (edits.length) turn.editStepCount += 1;
      for (const edit of edits) {
        let file = files.get(edit.path);
        if (!file) {
          file = { path: edit.path, relPath: edit.relPath, uri: fsPathToUri(edit.path), action: edit.action, editCount: 0, addedLines: 0, removedLines: 0, diffPreview: '', snippets: [] };
          files.set(edit.path, file);
          turn.files.push(file);
        }
        if (edit.action === 'create') file.action = 'create';
        file.editCount += 1;
        file.addedLines += edit.addedLines;
        file.removedLines += edit.removedLines;
        file.diffPreview = [file.diffPreview, edit.diffPreview].filter(Boolean).join('\n').slice(0, 12000);
        if (file.snippets.length < 8) {
          file.snippets.push({
            targetSnippet: edit.targetSnippet.slice(0, 2000),
            replacementSnippet: edit.replacementSnippet.slice(0, 2000),
          });
        }
        turn.totalAdded += edit.addedLines;
        turn.totalRemoved += edit.removedLines;
      }
    }
  } catch { /* The transcript may be rotated between stat and read. */ }
  return { turns, mtimeMs: stat.mtimeMs, size: stat.size };
}
