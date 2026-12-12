#!/usr/bin/env node
import { isValidConversationId, PLUGIN_ROOT } from '../lib/paths.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { cleanUserText } from '../lib/transcript-parser.mjs';
import { finalizeHookTurn, loadConversationTimeline, recordConversationWorkspace, recordHookEdit } from '../lib/review-store.mjs';
import { countProductionChangedLines, evaluateInlineCardInjection, syncTurnReviewArtifact } from '../lib/review-presenter.mjs';

const eventName = process.argv[2] || 'PostToolUse';
const TURN_LENS_INTENT_RE = /vibecraft|turn[\s-]?lens|改动解释|右栏|右侧栏|侧边栏|打开.*(?:审查|改动|面板|解释)|审核|检测代码|审查代码|检查代码/i;

function writeOutput(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj ?? {})}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

function trySyncArtifact(opts) {
  try {
    return Boolean(syncTurnReviewArtifact(opts));
  } catch (err) {
    if (process.env.VIBECRAFT_DEBUG === '1') {
      process.stderr.write(`[vibecraft artifact sync warning] ${err?.message || err}\n`);
    }
    return false;
  }
}

function loadLatestHookTimeline(payload) {
  return loadConversationTimeline({
    conversationId: payload.conversationId,
    artifactDirectoryPath: payload.artifactDirectoryPath,
    transcriptPath: payload.transcriptPath,
    workspaceRoot: payload.cwd || payload.workspacePaths?.[0] || '',
    onlyLatest: true,
  });
}

function handleEvent(name, payload) {
  if (!payload || typeof payload !== 'object') return {};

  if (name === 'SessionStart') {
    recordConversationWorkspace(payload);
    return {};
  }

  if (name === 'PreInvocation') {
    if (payload.invocationNum <= 1) {
      recordConversationWorkspace(payload);
    }
    if (payload.invocationNum > 1 || !isValidConversationId(payload.conversationId)) return {};
    const userText = cleanUserText(payload.lastUserInput ?? payload.last_user_input ?? '');
    if (!TURN_LENS_INTENT_RE.test(userText)) return {};
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage: `For explicit requests to open VibeCraft Turn Lens, call mcp_vibecraft_turn_lens_show_turn_review with conversationId "${payload.conversationId.trim()}".`,
        },
      }],
    };
  }

  if (name === 'PostToolUse') {
    // Pass failed edit tool calls too so review-store marks the turn as hook-observed without adding failed files.
    recordHookEdit(payload);
    return {};
  }

  if (name === 'PostInvocation') {
    const settings = createSettingsStore().get();
    if (!settings.syncArtifactCard && !settings.inlineSummaryCard) return {};
    const timeline = loadLatestHookTimeline(payload);
    const currentTurn = timeline.turns?.at(-1);
    if (!currentTurn || !Array.isArray(currentTurn.files) || currentTurn.files.length === 0) return {};

    let artifactAvailable = false;
    if (settings.syncArtifactCard) {
      artifactAvailable = trySyncArtifact({
        conversationId: payload.conversationId,
        artifactDirectoryPath: payload.artifactDirectoryPath,
        turn: currentTurn,
        allTurns: timeline.turns,
      });
    }
    const inline = evaluateInlineCardInjection({
      conversationId: payload.conversationId,
      artifactDirectoryPath: payload.artifactDirectoryPath,
      transcriptPath: payload.transcriptPath,
      timeline,
      settings,
      artifactAvailable,
    });
    if (!inline?.markdown) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: inline.markdown,
            },
          },
        },
      ],
    };
  }

  if (name === 'Stop') {
    const { turn, hasReview } = finalizeHookTurn(payload);
    if (!turn || !Array.isArray(turn.files) || turn.files.length === 0) {
      return {};
    }
    const settings = createSettingsStore().get();
    if (settings.syncArtifactCard) {
      const timeline = loadLatestHookTimeline(payload);
      const richTurn = timeline.turns.find((t) => t.turnKey === turn.turnKey) || turn;
      trySyncArtifact({
        conversationId: payload.conversationId,
        artifactDirectoryPath: payload.artifactDirectoryPath,
        turn: richTurn,
        allTurns: timeline.turns,
      });
    }
    if (hasReview || payload.continuationActive === true || payload.fullyIdle === false) {
      return {};
    }
    if (payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') {
      return {};
    }
    if (settings.reviewMode !== 'auto-agent') {
      return {};
    }
    if (turn.editConfidence === 'unconfirmed') {
      return {};
    }

    const changedLines = countProductionChangedLines(turn);
    if (changedLines < settings.minChangedLinesForAuto) {
      return {};
    }

    const convId = payload.conversationId || '';
    const fileList = turn.files.slice(0, 6).map((f) => f.relPath || f.path).join(', ');
    const reason = [
      `[VibeCraft:REVIEW_TURN] 本轮改动了 ${turn.files.length} 个文件（+${turn.totalAdded || 0}/-${turn.totalRemoved || 0}：${fileList}），尚未写入右侧栏改动解释。`,
      `请调用 \`vibecraft-reviewer\` 子 Agent（Model: "flash"）只读审查本轮改动，参数：conversationId="${convId}", turnKey="${turn.turnKey}", pluginRoot="${PLUGIN_ROOT}"。`,
      `审查结果请通过 \`node "${PLUGIN_ROOT}/scripts/vibecraft-cli.mjs" save-review --conversation-id "${convId}" --turn-key "${turn.turnKey}" --source agent --stdin\` 保存，完成后仅简短确认 1 句话即可。`,
    ].join(' ');

    return { decision: 'continue', reason };
  }

  return {};
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { raw += chunk; });
process.stdin.on('error', () => { writeOutput({}); process.exit(0); });
process.stdin.on('end', () => {
  try {
    const trimmed = raw.trim();
    const payload = trimmed ? JSON.parse(trimmed) : {};
    writeOutput(handleEvent(eventName, payload));
  } catch (err) {
    if (process.env.VIBECRAFT_DEBUG === '1') {
      process.stderr.write(`[vibecraft hook error] ${err?.stack || err}\n`);
    }
    writeOutput({});
  }
});
