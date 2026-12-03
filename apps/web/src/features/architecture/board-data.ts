const agentModule = 'apps/api/src/modules/agents/';
const executions = agentModule + 'agent-executions.service.ts';
const collaboration = agentModule + 'agent-collaboration.service.ts';

export type NodeSpec = {
  title: string;
  caption: string;
  detail: string;
  source: string;
  kind: 'entry' | 'control' | 'run' | 'record';
  page?: '/chat' | '/agents' | '/skills' | '/model-providers';
};

const loop = agentModule + 'native-agent-loop.ts';

export const nodes = {
  worklite: { title: 'WorkLite Agent Server', caption: '会话 · 执行 · 委派', kind: 'control', detail: '以会话接收请求，以执行记录保存每一步。Chat、后台 Agent 与工具共享同一个工作区。', source: executions },
  memory: { title: '工作区记忆', caption: 'ChatMemoriesService', kind: 'record', detail: 'Chat 可检索、保存和更新持久记忆，在后续对话中按需要取回。', source: agentModule + 'chat-memories.service.ts' },
  history: { title: '历史窗口', caption: 'recentChatHistory', kind: 'record', detail: '模型请求保留当前回合，历史回合按消息数、回合数和大小预算裁剪。', source: agentModule + 'chat-history-window.ts' },
  privateTool: { title: '私有工具', caption: 'Agent private tools', kind: 'run', detail: 'Agent 包可以声明命令工具或已分配的能力，协作运行时按所属 Agent 的定义调度。', source: agentModule + 'agent-private-tools.ts' },
  mcp: { title: 'MCP 服务', caption: 'McpRuntimeService', kind: 'run', detail: '按分配的服务建立连接、发现工具，并将调用交给对应的 MCP 服务。', source: agentModule + 'mcp-runtime.service.ts' },
  external: { title: '外部项目执行器', caption: 'ProjectExecutorService', kind: 'run', detail: '把任务交给配置的项目执行器，使用传入的工作目录和运行配置开展工作。', source: agentModule + 'project-executor.service.ts' },
  localExec: { title: '本机命令', caption: 'exec_command', kind: 'run', detail: '校验命令及工作目录，通过命令服务执行，并将退出码和输出返回给当前工具调用。', source: agentModule + 'chat-exec.ts' },
  failure: { title: '执行失败', caption: 'executionFailure', kind: 'record', detail: '将模型、工具或运行时异常转换成失败阶段、错误码和可展示的信息。', source: agentModule + 'agent-execution-failure.ts' },
  investigate: { title: '执行调查', caption: 'investigate_chat', kind: 'run', detail: '按需调查执行失败、请求记录或用量，向 Chat 返回调查结果。', source: agentModule + 'chat-investigation.service.ts' },
  cancel: { title: '中断执行', caption: 'cancel / AbortController', kind: 'control', detail: '记录取消状态，并向当前模型请求和正在执行的工具批次发送取消信号。', source: executions },
  ask: { title: '等待用户输入', caption: 'ask_question', kind: 'control', detail: '保存待答问题并暂停推进。用户作答后，结果进入当前执行。', source: executions },
  persist: { title: '执行记录', caption: 'SQLite · AgentHistoryService', kind: 'record', detail: '保存执行、工具调用与事件，可按任务追溯状态和调用记录。', source: agentModule + 'agent-history.service.ts' },
  artifact: { title: '文件与附件', caption: 'ArtifactStorageService', kind: 'record', detail: '保存产物文件供后续读取，任务可以用附件引用交付文件。', source: 'apps/api/src/modules/artifacts/artifact-storage.service.ts' },
  channels: { title: '对话入口', caption: 'Web · CLI · 微信', kind: 'entry', detail: '三个渠道接入 Chat。渠道管理器根据会话来源决定哪些客户端可以查看会话，以及消息如何交付。', source: 'apps/api/src/modules/connections/chat-channel-manager.ts', page: '/chat' },
  chat: { title: 'Chat 执行服务', caption: 'AgentExecutionsService', kind: 'control', detail: '接收用户输入并推进当前回合。模型可以直接作答、请求工具，或派发一个独立的后台任务。', source: executions },
  gateway: { title: '模型网关', caption: 'generateAgentStep', kind: 'run', detail: '将系统提示、消息和已开放的工具转换为模型请求，读取流式文本、工具调用和用量。', source: 'packages/model-gateway/src/ai-sdk-model-gateway.ts' },
  provider: { title: '模型服务', caption: 'Provider / Model', kind: 'run', detail: '网关使用为本次执行选定的 Provider 和模型发送请求。模型配置页面管理提供方及其可用模型。', source: 'apps/web/src/routes/model-providers.tsx', page: '/model-providers' },
  catalog: { title: 'Agent 定义', caption: 'AGENT.md · Skills · 私有工具', kind: 'entry', detail: '从 Agent 目录读取角色、职责、运行时和分配的能力，并识别顶层 Agent 与其子 Agent。', source: agentModule + 'agent-file-store.ts', page: '/agents' },
  dispatch: { title: '后台任务', caption: 'run_bg_task', kind: 'control', detail: 'Chat 按 Agent 和任务上下文创建或继续执行。派发回执包含任务标识，后续可据此查看进度或补充指令。', source: executions },
  runtime: { title: 'Agent 运行时', caption: 'Native / 外部执行器', kind: 'run', detail: '根据捕获的 Agent 配置进入原生模型循环、协作流程或外部执行器。协作任务还可调用分配给它的子 Agent。', source: executions },
  reports: { title: '任务回执', caption: '进度 · 提问 · 最终结果', kind: 'record', detail: '保存任务状态和报告。根据派发时的交付方式，结果可直接送回会话、唤起 Chat 后续处理，或留在任务记录中。', source: agentModule + 'chat-task-notice.ts' },
  user: { title: '用户消息', caption: '用户输入 / 插话', kind: 'entry', detail: '新消息启动回合。运行中提交的插话先排队，待当前工具批次完成，在下一次模型调用前进入上下文。', source: executions, page: '/chat' },
  context: { title: '装配上下文', caption: '历史窗口 · 可见工具', kind: 'control', detail: '根据当前回合拼装历史与可用工具。读取 Skill、列出执行记录或加载工具组，会影响下一步模型看到的工具定义。', source: agentModule + 'native-chat-tools.ts' },
  answer: { title: '对话回复', caption: '文本增量 → 最终消息', kind: 'record', detail: '执行服务把模型的文本增量发布给客户端，并保存回合结果。客户端可从会话记录恢复已保存的消息。', source: executions },
  batch: { title: '执行工具批次', caption: 'NativeAgentLoop.toolBatch', kind: 'run', detail: '按工具策略串行或并行执行。同一资源的操作按顺序进入，取消信号会传递给执行中的工具。', source: agentModule + 'native-agent-loop.ts' },
  results: { title: '回填工具结果', caption: 'tool-result', kind: 'record', detail: '整批调用结束后将结果按调用顺序追加到模型历史，再推进下一步。长输出可返回预览和完整记录引用。', source: executions },
  snapshot: { title: '捕获任务快照', caption: 'definitionSnapshot', kind: 'control', detail: '协作任务捕获 Agent、子 Agent 及其分配的技能和工具。继续同一任务时默认沿用快照。原生任务续跑时可显式刷新能力，重新捕获磁盘上的定义。', source: collaboration },
  lead: { title: '主 Agent', caption: '协作任务执行', kind: 'control', detail: '在当前任务的能力范围内选择工具、调用子 Agent 并处理结果。独立子任务可以并行，后续步骤可使用已有调用结果。', source: collaboration },
  child: { title: '子 Agent', caption: 'run_sub_agent', kind: 'run', detail: '接收主 Agent 给出的任务、目录与上下文，使用分配的模型、技能和工具执行，结果交回主 Agent。', source: collaboration },
  scripts: { title: 'Skill 脚本', caption: 'worklite-skill-runs', kind: 'run', detail: '运行器把调用时提供的 Skill 文件写入隔离的临时目录，再执行指定脚本。因此可以从任务快照追溯实际运行的版本。', source: 'apps/api/src/modules/skills/skill-script-runner.service.ts' },
  prepare: { title: '准备模型请求', caption: 'prepareRequest', kind: 'control', detail: '模型调用前执行准备钩子。执行服务可以在这里检查取消信号并发布当前活动。', source: loop },
  generate: { title: '请求模型', caption: 'generate', kind: 'run', detail: 'NativeAgentLoop 调用传入的生成函数，等待模型步骤返回。异常会交给收尾钩子并继续向调用方抛出。', source: loop },
  response: { title: '处理模型响应', caption: 'afterResponse', kind: 'control', detail: '模型步骤成功返回后触发响应钩子。调用方可记录这次请求的结束原因。', source: loop },
  finishStep: { title: '结束模型步骤', caption: 'finishStep', kind: 'record', detail: '在 finally 中执行。成功时收到空错误值，失败时收到该步骤捕获的异常。', source: loop },
  beforeTool: { title: '工具开始', caption: 'beforeTool', kind: 'control', detail: '取得本次调用需要的资源后，检查取消信号并触发开始钩子。', source: loop },
  executeTool: { title: '调用工具', caption: 'execute / onProgress', kind: 'run', detail: '工具接收取消信号和进度回调。执行中的进度可通过 onProgress 交还上层。', source: loop },
  afterTool: { title: '工具结束', caption: 'afterTool', kind: 'control', detail: '单个工具进入执行后会在 finally 中触发此钩子，传回该工具的成功或失败信息。', source: loop },
  finishBatch: { title: '结束批次', caption: 'finishBatch', kind: 'record', detail: '批次成功完成并通过取消检查后触发。并行模式等待全部工具结束，遇到未处理的失败则抛出异常。', source: loop },
  agentsPage: { title: 'Agents 页面', caption: '/agents', kind: 'entry', detail: '展示可委派的顶层 Agent。可以进入配置，也可以从列表选择 Agent，把任务带到 Chat。', source: 'apps/web/src/routes/agents/index.tsx', page: '/agents' },
  skillsPage: { title: 'Skills 页面', caption: '/skills', kind: 'entry', detail: '查找工作区里的 Skill，打开条目查看它的说明和文件。执行时能使用哪些技能取决于 Agent 的分配。', source: 'apps/web/src/routes/skills/index.tsx', page: '/skills' },
  chatPage: { title: 'Chat 页面', caption: '/chat', kind: 'entry', detail: '发送消息、回答待确认的问题、在运行时补充指令，或停止当前执行。页面接收执行快照和增量事件。', source: 'apps/web/src/features/chat/chat-pane.tsx', page: '/chat' },
  skillDetail: { title: '技能详情', caption: '配置与文件', kind: 'record', detail: '打开选中 Skill 的详情页面，查看对应条目、说明及包内文件。', source: 'apps/web/src/routes/skills/$skillId.tsx' },
} as const satisfies Record<string, NodeSpec>;

export type NodeId = keyof typeof nodes;

// Each node has one position in the atlas. Links back into the loop reuse that position.
export const branches: [NodeId, NodeId, string][] = [
  ['worklite', 'channels', '接入'], ['channels', 'chatPage', 'Web 对话'], ['chatPage', 'user', '提交消息'], ['user', 'cancel', '停止当前执行'],
  ['worklite', 'chat', '推进回合'], ['chat', 'context', '装配输入'], ['context', 'history', '投影历史'], ['context', 'memory', '按需检索'],
  ['chat', 'prepare', '开始模型步骤'], ['prepare', 'generate', '调用'], ['generate', 'gateway', '通过网关'], ['gateway', 'provider', '选择提供方'],
  ['generate', 'response', '成功返回'], ['response', 'finishStep', '步骤收尾'], ['finishStep', 'answer', '直接作答'],
  ['chat', 'batch', '分派工具'], ['batch', 'beforeTool', '获取资源'], ['beforeTool', 'executeTool', '执行'], ['executeTool', 'afterTool', '单次收尾'],
  ['afterTool', 'finishBatch', '汇合'], ['finishBatch', 'results', '写入工具结果'],
  ['executeTool', 'localExec', '本机命令'], ['executeTool', 'investigate', '按需调查'], ['executeTool', 'ask', '提问'],
  ['worklite', 'dispatch', '派发后台任务'], ['dispatch', 'snapshot', '固定执行定义'], ['snapshot', 'catalog', '捕获已分配能力'],
  ['catalog', 'agentsPage', '管理入口'], ['catalog', 'skillsPage', '关联技能'], ['skillsPage', 'skillDetail', '查看文件'],
  ['dispatch', 'runtime', '启动执行'], ['runtime', 'external', '外部引擎'], ['runtime', 'lead', '原生协作'],
  ['lead', 'child', '委派子任务'], ['lead', 'privateTool', '调用私有工具'], ['lead', 'scripts', '运行技能脚本'], ['lead', 'mcp', '调用 MCP 工具'],
  ['worklite', 'persist', '记录执行'], ['persist', 'reports', '任务报告'], ['reports', 'artifact', '附件交付'], ['persist', 'failure', '失败归因'],
];
export const returns: Partial<Record<NodeId, { to: NodeId; label: string }>> = {
  results: { to: 'context', label: '带工具结果回到下一步' },
  reports: { to: 'chat', label: '按交付方式返回 Chat' },
  ask: { to: 'results', label: '用户回答 → 工具结果' },
  child: { to: 'lead', label: '向主 Agent 交付结果' },
  user: { to: 'chat', label: '进入 Chat 回合' },
  executeTool: { to: 'dispatch', label: 'run_bg_task → 后台执行' },
};

export const cardWidth = 312, cardHeight = 164;
type Point = { x: number; y: number };
function layout() {
  const points = new Map<NodeId, Point>();
  let nextRow = 0;
  function place(id: NodeId, depth: number): number {
    const children = branches.filter(([parent]) => parent === id);
    const rows = children.map(([, child]) => place(child, depth + 1));
    const row = rows.length ? (rows[0]! + rows[rows.length - 1]!) / 2 : nextRow++;
    points.set(id, { x: 36 + depth * 436, y: 36 + row * 190 });
    return row;
  }
  place('worklite', 0);
  return points;
}
export const positions = layout();
export const bounds = {
  width: Math.max(...Array.from(positions.values(), p => p.x)) + cardWidth + 36,
  height: Math.max(...Array.from(positions.values(), p => p.y)) + cardHeight + 36,
};
