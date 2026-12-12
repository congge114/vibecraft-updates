import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { isPathInside } from './paths.mjs';

export async function describeWorkspaceReview(root, request) {
  if (!root || !isAbsolute(root)) throw new Error('尚未识别当前会话的项目目录。');
  let cwd;
  try {
    cwd = await realpath(root);
  } catch {
    throw new Error('无法访问当前会话的项目目录，请检查目录是否存在。');
  }
  const text = String(request.text || '').trim();
  let task;
  switch (request.mode) {
    case 'all':
      task = '审查整个项目的业务源代码，包括本次没有改动的文件。先列出审查范围，跳过依赖和生成物，按严重程度给出有证据的问题、影响和修复建议。说明实际覆盖范围与遗漏。';
      break;
    case 'file': {
      if (!text || isAbsolute(text)) throw new Error('请输入项目内文件的相对路径。');
      const path = await realpath(resolve(cwd, text)).catch(() => null);
      if (!path || !isPathInside(cwd, path) || !(await stat(path).catch(() => null))?.isFile()) {
        throw new Error('找不到该项目内的文件，请检查相对路径。');
      }
      const name = relative(cwd, path);
      task = '审查指定文件的完整内容，给出有证据的问题、影响和修复建议。文件路径为 ' + JSON.stringify(name);
      break;
    }
    case 'business':
      if (!text || text.length > 2000) throw new Error('请输入 1 到 2000 字的业务描述。');
      task = '根据以下业务描述，在项目中查找实现，解释从入口到结果的调用链、数据变化与异常分支。标出找不到依据的环节。业务描述为 ' + JSON.stringify(text);
      break;
    default:
      throw new Error('未知的审查类型。');
  }
  return { cwd, task };
}
