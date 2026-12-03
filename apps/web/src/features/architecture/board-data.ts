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
export type BoardView = {
  title: string;
  description: string;
  rows: (NodeId | null)[][];
  edges: [NodeId, NodeId][];
};

export const views: BoardView[] = [
  { title: '架构总览', description: '从用户消息到模型回复，以及 Chat 派发后台任务的路径。',
    rows: [['channels', 'chat', 'gateway', 'provider'], ['catalog', 'dispatch', 'runtime', 'reports']],
    edges: [['channels','chat'], ['chat','gateway'], ['gateway','provider'], ['chat','dispatch'], ['catalog','dispatch'], ['dispatch','runtime'], ['runtime','reports']] },
  { title: 'Chat 工具循环', description: '模型可以直接回复，也可以执行一批工具，将结果带回下一步。',
    rows: [['user','context','gateway','answer'], [null,'results','batch',null]],
    edges: [['user','context'], ['context','gateway'], ['gateway','answer'], ['gateway','batch'], ['batch','results'], ['results','context']] },
  { title: '任务委派', description: '从定义快照进入协作执行，按任务需要调用子 Agent 或 Skill。',
    rows: [[null,'catalog','child',null], ['dispatch','snapshot','lead','reports'], [null,null,'scripts',null]],
    edges: [['dispatch','snapshot'], ['catalog','snapshot'], ['snapshot','lead'], ['lead','reports'], ['lead','child'], ['lead','scripts']] },
  { title: '运行钩子', description: '上排是模型步骤，下排是工具批次。箭头表示正常完成时的调用顺序。',
    rows: [['prepare','generate','response','finishStep'], ['beforeTool','executeTool','afterTool','finishBatch']],
    edges: [['prepare','generate'], ['generate','response'], ['response','finishStep'], ['beforeTool','executeTool'], ['executeTool','afterTool'], ['afterTool','finishBatch']] },
  { title: '页面操作', description: '从 Web 页面进入对应功能。选中页面节点可打开实际入口。',
    rows: [['agentsPage','catalog'], ['chatPage','chat'], ['skillsPage','skillDetail'], ['provider','gateway']],
    edges: [['agentsPage','catalog'], ['chatPage','chat'], ['skillsPage','skillDetail'], ['provider','gateway']] },
];
