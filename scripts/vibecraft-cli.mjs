#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeRelPath } from '../lib/paths.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { analyzeTurnCraft } from '../lib/craft-analyzer.mjs';
import { loadConversationTimeline, saveTurnReview } from '../lib/review-store.mjs';
import { buildLocalFallbackReview } from '../lib/ai-reviewer.mjs';
import { syncTurnReviewArtifact } from '../lib/review-presenter.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith('--')) {
      const eq = cur.indexOf('=');
      if (eq > 2) {
        args[cur.slice(2, eq)] = cur.slice(eq + 1);
        continue;
      }
      const key = cur.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(cur);
    }
  }
  return args;
}

function readStdin() {
  return new Promise((resolvePromise, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolvePromise(data));
    process.stdin.on('error', reject);
  });
}

function printJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function usage() {
  process.stderr.write([
    'Usage: node scripts/vibecraft-cli.mjs <command> [options]',
    'Commands:',
    '  inspect-turn  --conversation-id <id> [--turn-key <key>] [--workspace <dir>] [--artifact-dir <dir>]',
    '  save-review   --conversation-id <id> --turn-key <key> [--source agent|byok] [--artifact-dir <dir>] (--file <path> | --stdin)',
    '  analyze-diff  [--workspace <dir>] <file...>',
  ].join('\n') + '\n');
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (!cmd || cmd === '--help' || cmd === '-h') {
    usage();
    process.exit(cmd ? 0 : 1);
  }

  if (cmd === 'inspect-turn') {
    const conversationId = args['conversation-id'] || args.conv || '';
    const artifactDirectoryPath = args['artifact-dir'] || '';
    const workspaceRoot = args.workspace ? resolve(args.workspace) : '';
    const timeline = loadConversationTimeline({ conversationId, workspaceRoot, artifactDirectoryPath });
    const explicitKey = typeof args['turn-key'] === 'string' ? args['turn-key'].trim() : '';
    const turn = explicitKey
      ? timeline.turns.find((t) => t.turnKey === explicitKey) || null
      : timeline.turns.find((t) => t.turnKey === timeline.latestTurnKey) || timeline.turns.at(-1) || null;
    if (!turn) {
      printJson({
        ok: false,
        error: explicitKey ? `Turn not found: ${explicitKey}` : 'No turn found for conversation.',
        conversationId,
        turnKey: explicitKey || undefined,
      });
      process.exit(1);
    }
    printJson({
      ok: true,
      conversationId: timeline.conversationId,
      turnKey: turn.turnKey,
      turnIndex: turn.turnIndex,
      userPrompt: turn.userPrompt,
      assistantSummary: turn.assistantSummary,
      totalAdded: turn.totalAdded,
      totalRemoved: turn.totalRemoved,
      files: turn.files.map((f) => ({
        path: f.path,
        relPath: f.relPath,
        action: f.action,
        addedLines: f.addedLines,
        removedLines: f.removedLines,
        diffPreview: f.diffText || f.diffPreview || '',
      })),
      staticAnalysis: turn.staticAnalysis,
      existingReview: turn.review,
      localFallback: buildLocalFallbackReview(turn),
    });
    return;
  }

  if (cmd === 'save-review') {
    const conversationId = args['conversation-id'] || args.conv || '';
    const artifactDirectoryPath = args['artifact-dir'] || '';
    const turnKey = args['turn-key'] || '';
    const source = args.source === 'byok' ? 'byok' : 'agent';
    if ((!conversationId && !artifactDirectoryPath) || !turnKey) {
      throw new Error('save-review requires --conversation-id (or --artifact-dir) and --turn-key');
    }
    if (args.file === true) {
      throw new Error('save-review --file requires a valid file path');
    }
    const raw = typeof args.file === 'string' && args.file.trim()
      ? readFileSync(resolve(args.file), 'utf8')
      : await readStdin();
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('save-review expects a JSON object payload');
    }
    const saved = saveTurnReview({
      conversationId,
      artifactDirectoryPath,
      turnKey,
      review: parsed,
      source,
    });
    let artifactPath = '';
    let artifactWarning = '';
    if (createSettingsStore().get().syncArtifactCard) {
      try {
        const timeline = loadConversationTimeline({ conversationId, artifactDirectoryPath, onlyLatest: true });
        const richTurn = timeline.turns.find((t) => t.turnKey === turnKey);
        if (richTurn && richTurn.turnKey === timeline.latestTurnKey) {
          const synced = syncTurnReviewArtifact({
            conversationId,
            artifactDirectoryPath,
            turn: richTurn,
            allTurns: timeline.turns,
          });
          artifactPath = synced?.artifactPath || '';
        }
      } catch (err) {
        artifactWarning = err?.message || 'Artifact sync failed';
      }
    }
    printJson({
      ok: true,
      turnKey: saved.turnKey,
      source: saved.source,
      updatedAt: saved.updatedAt,
      status: saved.craftVerdict?.status,
      cohesionScore: saved.craftVerdict?.cohesionScore,
      restraintScore: saved.craftVerdict?.restraintScore,
      findingsCount: Array.isArray(saved.findings) ? saved.findings.length : 0,
      artifactPath,
      ...(artifactWarning ? { artifactWarning } : {}),
    });
    return;
  }

  if (cmd === 'analyze-diff') {
    const workspaceRoot = resolve(args.workspace || process.cwd());
    const files = args._.map((p) => {
      const abs = resolve(workspaceRoot, p);
      return { path: abs, relPath: normalizeRelPath(abs, workspaceRoot), action: 'edit' };
    });
    const result = analyzeTurnCraft({ files, workspaceRoot });
    printJson({ ok: true, workspaceRoot, ...result });
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  process.stderr.write(`[vibecraft-cli] ${err?.message || err}\n`);
  process.exit(1);
});
