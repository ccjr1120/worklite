import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillEntry } from './agent-packages';

const name = 'worklite-guide';
const description = '了解 WorkLite 的使用方式，包括 Chat、Coder Agent、后台任务派发、续办与结果回传。';

const markdown = `---
name: ${name}
description: ${description}
---

# WorkLite 使用指南

## Chat 和 Coder Agent

Chat 回答平台使用问题，也可以查看已知路径下的简短文件内容。代码调查、实现、验证和 Git 操作由 Coder 执行。

Coder Agent 的运行流程从 Chat 收集任务要求、约束和项目的绝对路径开始。Chat 通过后台任务派发给 Coder，后台任务模块记录要求及状态。Coder 在指定项目目录中使用配置的执行引擎完成调查或实现，再将结果写回任务。平台支持 Codex 和 Claude 执行引擎，具体选择取决于当前配置。

## 派发与续办

派发成功后，Chat 立即回复任务标识。任务在后台运行，你可以继续发送其他消息。任务结束或取消后，可以提供原任务标识和新要求来续办。已有执行会话时，Coder 会接续该会话。你也可以用任务标识询问进度。

## 结果回传

默认在后台任务完成或失败时通知原会话。明确要求静默执行时，任务状态和结果随任务记录保存，可以稍后主动查询。
`;

export function chatGuideEntry(agentDirectory: string): SkillEntry {
  const directory = join(agentDirectory, '.bundled-skills', name);
  return { name, description, directory, file: join(directory, 'SKILL.md') };
}

export async function installChatGuide(agentDirectory: string): Promise<void> {
  const { directory, file } = chatGuideEntry(agentDirectory);
  await mkdir(directory, { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, markdown, { flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}
