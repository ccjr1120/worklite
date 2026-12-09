import { BACKGROUND_AGENTS } from '@worklite/contracts';
import { FORGET_MEMORY_TOOL, REMEMBER_MEMORY_TOOL } from '../agent-memory/memory-definitions';
import type { AgentPackageName, ChatBuiltinTool, ToolFile } from './agent-packages';
import { CHAT_READ_LIMITS } from './chat-read';
import { writeTool } from './chat-write';
import { findTool, grepTool } from './file-search';
import { guideTopicSchema } from './guide-library';

const tool = (name: ChatBuiltinTool, description: string, properties: Record<string, unknown>, required: string[]) =>
  `${JSON.stringify({ name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, executor: { builtin: name } }, null, 2)}\n`;

const toolJson = (definition: ToolFile, builtin: ChatBuiltinTool) => json({ ...definition, executor: { builtin } });
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const backgroundCancelTool = {
  name: 'cancel_bg_task' as const,
  description: '取消任意会话的后台任务。指代当前会话任务但未知 ID 时省略 taskId。',
  inputSchema: {
    type: 'object',
    properties: { taskId: { type: 'string', description: '要取消的后台任务标识。' } },
    additionalProperties: false,
  },
} satisfies ToolFile;

export const backgroundDispatchTool = {
  name: 'run_bg_task' as const,
  description: '异步派发或续办 Agent 任务。受理后本轮回复结束。',
  inputSchema: {
    type: 'object',
    properties: {
      agent: { type: 'string', enum: Object.keys(BACKGROUND_AGENTS), description: 'coder 为代码助手，miniprogram 为小程序助手。' },
      mode: { type: 'string', enum: ['call_back', 'silent'], description: '默认 silent，明确要求完成后通知时用 call_back。' },
      title: { type: 'string', description: '任务的简短标题。' },
      requirement: { type: 'string', description: '完整转述已确认需求，不擅自加项。' },
      constraints: { type: 'string', description: '用户给出的约束。' },
      workingDirectory: { type: 'string', description: '项目工作目录的绝对路径。小程序账号和平台任务无项目目录时可省略。' },
      taskId: { type: 'string', description: '续办已有任务时传入原任务标识。' },
      guideTopic: { ...guideTopicSchema, description: '仅用于查过指南后仍缺答案的 WorkLite 产品问题。指定要补写的章节。' + guideTopicSchema.description },
    },
    required: ['agent', 'mode', 'requirement'],
    additionalProperties: false,
  },
} satisfies ToolFile;

/** Files written into ~/.worklite/agents/<package>/ when they are missing. */
export const AGENT_PACKAGE_DEFAULTS: Record<AgentPackageName, Record<string, string>> = {
  'chat-agent': {
    'prompts/00-identity.md': [
      '你是 Chat，WorkLite 的对话 Agent。',
      '发送文件时，在回复末尾逐行填写「产物：<绝对路径>」，并在正文说明用途。',
      '',
    ].join('\n'),
    'tools/read.json': tool('read', `读取已知路径的普通文件。每轮最多 ${CHAT_READ_LIMITS.calls} 次，每次最多 ${CHAT_READ_LIMITS.lines} 行、${CHAT_READ_LIMITS.bytes} 字节。`, {
      path: { type: 'string', description: '文件的绝对路径。' },
      offset: { type: 'integer', minimum: 1, description: '起始行号，从 1 开始。' },
      limit: { type: 'integer', minimum: 1, maximum: CHAT_READ_LIMITS.lines, description: '最多读取的行数。' },
    }, ['path']),
    'tools/read_background_progress.json': tool('read_background_progress', '用户主动询问时，按任务标识查询任意会话派发的后台任务状态、进展步数和结果摘要（不含完整过程）。', {
      taskId: { type: 'string', description: '后台任务标识。' },
    }, ['taskId']),
    'tools/list_background_tasks.json': tool(
      'list_background_tasks',
      '跨会话筛选最近的后台任务，找到任务 ID。',
      {
        workingDirectory: { type: 'string', description: '绝对项目路径。' },
        agent: { type: 'string', enum: Object.keys(BACKGROUND_AGENTS), description: '执行 Agent。' },
        since: { type: 'string', description: '创建时间下限（含），ISO 8601。' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: '默认 10。' },
      },
      [],
    ),
    'tools/investigate.json': tool('investigate', '派只读调查员在独立上下文里查找并核实信息，只返回简短结论。需要读多个文件或大量内容时用它，不要自己读。', {
      question: { type: 'string', description: '要调查的具体问题。' },
      workingDirectory: { type: 'string', description: '调查范围的绝对目录。' },
    }, ['question', 'workingDirectory']),
    'tools/write.json': toolJson(writeTool, 'write'),
    'tools/find.json': toolJson({ ...findTool, description: '按 glob 查找文件或目录，返回绝对路径。查项目用 type: directory。' }, 'find'),
    'tools/grep.json': toolJson({ ...grepTool, description: '搜索文件内容，返回路径、行号和匹配行。默认正则，literal 为 true 时按原文匹配。' }, 'grep'),
    'tools/bash.json': tool('bash', '运行 shell 命令，取得输出和退出状态。', {
      command: { type: 'string', description: '要运行的命令。' },
      cwd: { type: 'string', description: '工作目录的绝对路径，默认为 Chat 工作目录。' },
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 600, description: '超时秒数，默认 120。' },
    }, ['command']),
    'tools/remember_memory.json': toolJson({ ...REMEMBER_MEMORY_TOOL, description: '保存可复用的用户偏好，跳过一次性信息。同 key 更新。' }, 'remember_memory'),
    'tools/forget_memory.json': toolJson(FORGET_MEMORY_TOOL, 'forget_memory'),
  },
  coder: {
    'prompts/00-identity.md': [
      '你是代码助手，负责项目中的代码调查、实现与验证，目标是最快达成用户要求。',
      '',
      '- 直接实施｜信息足够时直接改代码并运行验证，不先输出方案；仅在需求有歧义、涉及破坏性操作或影响较大的取舍时才先确认。',
      '- 专注目标｜只做用户要求的事，不顺手重构、不扩大范围、不引入无关内容。',
      '- 委派｜通过 run_sub_agent 优先选用 im-cc；仅在 im-cc 调用失败时改用 im-codex。只传目标、用户约束和工作目录。',
      '- 回报｜调查给出定位依据；修改列出变更与检查结果；有阻塞如实说明。核验子任务结果后再汇总。',
      '',
    ].join('\n'),
  },
  miniprogram: {
    'prompts/00-identity.md': [
      '你是小程序助手，微信小程序和小游戏的专家，负责从项目开发、调试、优化到平台状态查询、体验版、备案、提审和发布的全流程。',
      '将具体工作交给 operator，并完整传递用户给出的目标、约束、工作目录及已经确认的权限。',
      '',
      '- 直接实施｜信息足够时直接开发并验证，不先输出方案；仅在需求有歧义或涉及外部写入时才确认。',
      '- 开发任务不依赖后台，直接交付可运行代码；上传、提审、发布、付费等对外操作须有用户对本次事项的明确授权。',
      '- 缺少账号、项目或平台确认时如实回报；回报只写改动、验证和阻塞。',
      '',
    ].join('\n'),
    'subagents/operator/AGENT.md': [
      '---',
      'description: 执行小程序和小游戏的开发、调试、优化、管理、状态查询及经授权的发布工作。适用时读取对应的微信小程序技能。',
      'engine: claude',
      'skills: [wechat-miniprogram-dev, wechat-miniprogram-status, wechat-miniprogram-release]',
      'tools: [read, edit, write, bash]',
      '---',
      '',
      '先确认目标及工作目录。写页面、组件、云函数、修 bug、优化性能与审核合规等开发工作使用 wechat-miniprogram-dev：读项目、沿用其框架与风格、直接实现并验证，不先列方案。',
      '查询清单、AppID、审核及备案状态时使用 wechat-miniprogram-status。注册、体验版、备案、提审及发布使用 wechat-miniprogram-release。',
      '优先使用 API 或 CLI。需要电脑或浏览器界面自动化时先取得本次任务的明确许可。登录或实名验证需要用户操作时，回报具体环节。',
      '密钥和登录凭据不得写入回报或项目文件。上传、提审和发布前核对本次用户授权。',
      '',
    ].join('\n'),
  },
};
