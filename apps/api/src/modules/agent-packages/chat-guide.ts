import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SkillEntry, ToolFile } from './agent-packages';

const name = 'worklite-guide';
const description = '按主题了解 WorkLite 的 Agent、后台任务、消息渠道、模型网关、远程接入及用量记录。';

export const workliteGuide = {
  agents: {
    title: 'Chat、Coder 与子 Agent',
    text: `## Chat、Coder 与子 Agent

Chat 在 Web、CLI 或微信接收用户消息，直接回答 WorkLite 使用问题。用户要求调查项目代码、实现、验证或进行 Git 操作时，Chat 收集任务要求、约束和项目绝对路径，交给后台任务模块。Coder 在指定项目目录内编排任务，并把子 Agent 的结果汇总给后台任务模块。

Chat 可以用 \`find_projects\` 从主机用户的主目录按目录名或项目内文本关键词查找项目，并返回绝对路径。有多个匹配时可选择目标项目。

配置检索用 \`find_config\`，只访问 Agent 配置目录。明确要求修改时用 \`write_config\`，每轮最多写一次，每次只写一个文本配置文件。修改已有文件前会创建备份，工具返回改动的 diff。

Coder 是独立的 WorkLite Agent Runtime 实例。它和 Chat 一样通过内置 Agent Loop 调用 Gateway，沿用 \`chat-agent/model.json\` 的模型顺序。

Coder 通过 \`run_sub_agent\` 根据任务目标和角色说明选择已配置的子 Agent。Codex 和 Claude 子 Agent 每次委派开启自己的执行会话，native 子 Agent 通过 WorkLite 内置 Agent Loop 执行。

子任务工作目录须位于父任务目录内。需要先调查再实现时，Coder 可以依次委派并把调查结论传给实现子 Agent。子 Agent 的定义位于 \`coder/subagents/<名称>/AGENT.md\`。可以在 Chat 查询 Coder 的运行方式和子 Agent 名单。`,
  },
  background_tasks: {
    title: '后台任务、进度与续办',
    text: `## 后台任务、进度与续办

Chat 收到项目级工作请求后收集要求和约束。新的 Coder 任务需要运行 WorkLite 主机上的项目绝对路径。受理后 Chat 回报任务 ID 并结束这一轮，任务在后台独立执行，用户可以继续聊天。

默认采用 \`call_back\`，任务完成或失败时自动回到原会话。明确要求静默时采用 \`silent\`，状态和结果保存在任务记录。CLI 的后台任务列表显示进行中和最近结束的任务。询问单项进度时提供原任务 ID，Chat 使用任务进度查询；不知道任务 ID 时，Chat 会按项目目录或时间检索当前会话最近的任务来定位。

任务结束或取消后，可提供原任务 ID 和新要求续办。续办沿用原任务 ID，默认沿用原工作目录。Coder 结合前次要求和已有回报重新安排子 Agent。服务重启时，中断的后台任务会记为失败，可用原任务 ID 续办。`,
  },
  channels: {
    title: 'Web、CLI 与微信会话',
    text: `## Web、CLI 与微信会话

Web 的「Chat」用于开始和查看对话。CLI 中 \`wlc\` 默认开始新对话，\`wlc -c\` 接续这个服务地址下最近使用的 CLI 会话，\`wlc -r <会话 ID>\` 打开指定会话，\`wlc sessions\` 列出 CLI 会话。\`wlc -p "问题"\` 运行一轮后退出，\`--json\` 以 JSON 输出。

交互式 CLI 的 \`/new\` 和 \`/clear\` 开始新会话，\`/resume <会话 ID>\` 恢复指定会话，\`/split\` 在下方打开第二个会话面板，\`/unsplit\` 收起，F2 切换焦点，\`/reload\` 重新加载 CLI。输入 \`exit\` 或 \`/exit\` 退出。回复生成期间可以继续输入，服务端在同一会话中按顺序处理。输入框为空时按 Esc 撤回最后一条排队消息，队列为空时停止本轮回复。

在 Web 的「Chat」中打开「微信设置」扫码绑定。微信发送「新对话」会开启并切换到新会话。后台任务结果按通知方式回到原会话。微信会分段发送长回复，图片和文件通过微信原生消息投递。`,
  },
  models: {
    title: '模型提供商、Gateway 与模型选择',
    text: `## 模型提供商、Gateway 与模型选择

在「模型提供商」管理供应商及其模型，公开模型 ID 格式是 \`供应商名/模型名\`。在 \`chat-agent/model.json\` 用 \`model\` 配置一个 ID 或按优先级配置一组 ID。Coder 沿用 Chat 的模型顺序。子 Agent 可单独配置模型。使用 Gateway 模型时，Codex 引擎需要 Responses 协议，Claude 引擎可使用 Anthropic Messages 协议。

Codex 和 Antigravity 订阅在模型提供商的「账号池」里授权，授权后分别使用 \`codex/<model>\` 与 \`antigravity/<model>\`。第三方客户端使用远程 Gateway API 时，在模型提供商页面生成 Gateway API Key，Base URL 为 WorkLite HTTPS 地址加 \`/api/gateway/v1\`。通过 \`GET /models\` 查看可用模型，使用生成的密钥做请求认证。

可以在 Chat 查询 Chat 与 Coder 共用的候选模型顺序和 Gateway 服务状态。配置模型与单次请求实际选用的模型有区别，后者见 Gateway 请求记录。`,
  },
  remote_access: {
    title: '本地启动、远程登录与连接问题',
    text: `## 本地启动、远程登录与连接问题

本机 macOS 通过 \`~/Applications/WorkLite.app\` 启动。服务端部署后用 \`worklite restart\` 接管新版本。远程 Web 和 CLI 访问同一 HTTPS 入口，主机以 \`~/.worklite/remote-web.json\` 配置入口地址和监听 IP。

远程在浏览器打开 HTTPS 地址，或在 CLI 运行 \`wlc login <HTTPS 地址>\`。\`wlc status\` 检查连接，\`wlc logout\` 撤销当前登录。\`wlc\` 会检查服务端发布的 CLI 版本，更新后运行当前版本。项目路径使用服务端的绝对路径。

碰到连接报错，先确认主机在线、地址和端口可达、HTTPS 证书覆盖访问地址且客户端信任其 CA。服务使用私有 CA 时，Node.js 客户端可用 \`NODE_EXTRA_CA_CERTS\` 加载 CA 证书。主机 IP 变化后，检查远程入口的监听地址和证书，再用新地址重新登录。`,
  },
  records: {
    title: '用量、请求记录与回放',
    text: `## 用量、请求记录与回放

Gateway 记录模型请求的状态、用量及执行归因。排查某个会话的消耗时按会话 ID 查请求记录，区分 Chat 回合和 Coder 任务，分别检查请求次数、模型、输入、输出与缓存用量。任务的状态、产物及工具活动保存在任务记录。

Gateway 默认只保存请求元数据和用量。正文回放需要管理员提前启用采集并配置回放凭据，且只覆盖保留期内已采集的记录。后台清理根据各类记录的保留策略回收数据库空间，已保存的会话和任务结果仍可独立查看。`,
  },
} as const;

export type WorkliteGuideTopic = keyof typeof workliteGuide;

export const workliteGuideTool = {
  name: 'read_worklite_guide',
  description: '按主题读取 WorkLite 详细使用指南。用户问当前 Agent、模型配置或当前会话渠道时，设置 includeCurrent。只查询信息。',
  inputSchema: {
    type: 'object',
    properties: {
      topic: {
        type: 'string',
        enum: Object.keys(workliteGuide),
        description: Object.entries(workliteGuide).map(([key, { title }]) => `${key}（${title}）`).join('、'),
      },
      includeCurrent: {
        type: 'boolean',
        description: '同时读取当前实例信息。适用于 agents、models 和 channels，分别返回 Agent 配置、模型配置及 Gateway 状态、当前会话渠道。',
      },
    },
    required: ['topic'],
    additionalProperties: false,
  },
} as const satisfies ToolFile;

const markdown = `---
name: ${name}
description: ${description}
---

# WorkLite 使用指南

调用 read_worklite_guide 获取与问题相关的章节。问当前 Coder 运行方式、子 Agent、模型配置或会话渠道时，传 includeCurrent: true。

${Object.entries(workliteGuide).map(([key, { title }]) => `- ${key} · ${title}`).join('\n')}

平台使用问题和当前配置查询由 Chat 直接回答。用户要求调查或修改项目代码时才派发给 Coder。用户问已有任务的进度时，按任务标识查询。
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
