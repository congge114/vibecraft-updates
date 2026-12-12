import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describeWorkspaceReview } from '../lib/workspace-review-task.mjs';

const exec = promisify(execFile);

function run(file, args, options) {
  const pending = exec(file, args, options);
  // Codex also reads piped stdin when a prompt argument is supplied.
  pending.child.stdin.end();
  return pending;
}
const timeout = 600_000;

async function codexBinary() {
  if (process.platform === 'win32') return 'codex.exe';
  const local = join(homedir(), '.local', 'bin', 'codex');
  return access(local).then(() => local, () => 'codex');
}

export async function runCodexWorkspaceAudit(root, request, command = run) {
  const { cwd, task } = await describeWorkspaceReview(root, request);
  const prompt = [
    '对当前项目做只读分析。只查看当前项目的源码，不修改文件，不运行项目脚本，不调用外部工具或联网。',
    task,
    '直接在最终回复中写完整中文报告。引用真实文件和行号，说明覆盖范围，以及哪些结论缺少依据。',
  ].join('\n');
  const scratch = await mkdtemp(join(tmpdir(), 'vibecraft-codex-'));
  const reportPath = join(scratch, 'report.md');
  try {
    await command(await codexBinary(), [
      '--ask-for-approval', 'never',
      'exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
      '--disable', 'plugins', '--disable', 'hooks',
      '--output-last-message', reportPath, '--', prompt,
    ], { cwd, timeout, maxBuffer: 4 * 1024 * 1024 });
    const report = (await readFile(reportPath, 'utf8').catch(() => '')).trim();
    if (!report) throw new Error('Codex 已结束审查，但最终回复为空。');
    return report;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('无法启动 Codex CLI，请检查本机安装。');
    if (error.killed) throw new Error('Codex 审查未在 10 分钟内完成。');
    if (error.stderr) {
      const detail = error.stderr.split('\n').filter(line => /^ERROR:/.test(line)).at(-1);
      throw new Error(detail ? 'Codex 审查失败。' + detail.slice(6, 306) : 'Codex 审查失败，请检查 Codex 的登录状态和模型配置。');
    }
    throw error;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function runCodexAuditIntoState(state, root, request, onDone) {
  const workspace = { busy: true, mode: request.mode, startedAt: Date.now() };
  state.workspace = workspace;
  try {
    workspace.message = await runCodexWorkspaceAudit(root, request);
  } catch (error) {
    workspace.message = error.message;
  } finally {
    workspace.busy = false;
    onDone?.(workspace);
  }
}
