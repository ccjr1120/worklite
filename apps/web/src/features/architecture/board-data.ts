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

const chatPane = 'apps/web/src/features/chat/chat-pane.tsx';
const chatStream = 'apps/web/src/features/chat/use-chat-stream.ts';
const loop = agentModule + 'native-agent-loop.ts';

export const nodes = {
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
  chat: { title: '接管 Chat 回合', caption: 'AgentExecutionsService', kind: 'control', detail: '接收用户输入并推进当前回合。模型可以直接作答、请求工具，或派发一个独立的后台任务。', source: executions },
  gateway: { title: '模型网关', caption: 'generateAgentStep', kind: 'run', detail: '将系统提示、消息和已开放的工具转换为模型请求，读取流式文本、工具调用和用量。', source: 'packages/model-gateway/src/ai-sdk-model-gateway.ts' },
  provider: { title: '模型服务', caption: 'Provider / Model', kind: 'run', detail: '网关使用为本次执行选定的 Provider 和模型发送请求。模型配置页面管理提供方及其可用模型。', source: 'apps/web/src/routes/model-providers.tsx', page: '/model-providers' },
  catalog: { title: 'Agent 定义', caption: 'AGENT.md · Skills · 私有工具', kind: 'entry', detail: '从 Agent 目录读取角色、职责、运行时和分配的能力，并识别顶层 Agent 与其子 Agent。', source: agentModule + 'agent-file-store.ts', page: '/agents' },
  dispatch: { title: '后台任务', caption: 'run_bg_task', kind: 'control', detail: 'Chat 按 Agent 和任务上下文创建或继续执行。派发回执包含任务标识，后续可据此查看进度或补充指令。', source: executions },
  runtime: { title: 'Agent 运行时', caption: 'Native / 外部执行器', kind: 'run', detail: '根据捕获的 Agent 配置进入原生模型循环、协作流程或外部执行器。协作任务还可调用分配给它的子 Agent。', source: executions },
  reports: { title: '任务回执', caption: '进度 · 提问 · 最终结果', kind: 'record', detail: '保存任务状态和报告。根据派发时的交付方式，结果可直接送回会话、唤起 Chat 后续处理，或留在任务记录中。', source: agentModule + 'chat-task-notice.ts' },
  user: { title: '编辑并发送消息', caption: 'ChatPane.send', kind: 'entry', detail: '发送前展开已上传的图片引用。有待答问题时附上 questionId，运行中的补充输入进入插话队列。', source: chatPane, page: '/chat' },
  context: { title: '装配模型上下文', caption: 'systemPrompt · messages · tools', kind: 'control', detail: '根据当前回合拼装历史与可用工具。读取 Skill、列出执行记录或加载工具组，会影响下一步模型看到的工具定义。', source: executions },
  answer: { title: '对话回复', caption: '文本增量 → 最终消息', kind: 'record', detail: '执行服务把模型的文本增量发布给客户端，并保存回合结果。客户端可从会话记录恢复已保存的消息。', source: executions },
  batch: { title: '执行工具批次', caption: 'NativeAgentLoop.toolBatch', kind: 'run', detail: '按工具策略串行或并行执行。同一资源的操作按顺序进入，取消信号会传递给执行中的工具。', source: agentModule + 'native-agent-loop.ts' },
  results: { title: '回填工具结果', caption: 'tool-result', kind: 'record', detail: '整批调用结束后将结果按调用顺序追加到模型历史，再推进下一步。长输出可返回预览和完整记录引用。', source: executions },
  snapshot: { title: '捕获任务快照', caption: 'definitionSnapshot', kind: 'control', detail: '协作任务捕获 Agent、子 Agent 及其分配的技能和工具。继续同一任务时默认沿用快照。原生任务续跑时可显式刷新能力，重新捕获磁盘上的定义。', source: collaboration },
  lead: { title: '主 Agent', caption: '协作任务执行', kind: 'control', detail: '在当前任务的能力范围内选择工具、调用子 Agent 并处理结果。独立子任务可以并行，后续步骤可使用已有调用结果。', source: collaboration },
  child: { title: '子 Agent', caption: 'run_sub_agent', kind: 'run', detail: '接收主 Agent 给出的任务、目录与上下文，使用分配的模型、技能和工具执行，结果交回主 Agent。', source: collaboration },
  scripts: { title: 'Skill 脚本', caption: 'worklite-skill-runs', kind: 'run', detail: '运行器把调用时提供的 Skill 文件写入隔离的临时目录，再执行指定脚本。因此可以从任务快照追溯实际运行的版本。', source: 'apps/api/src/modules/skills/skill-script-runner.service.ts' },
  prepare: { title: '进入 Agent Loop', caption: 'NativeAgentLoop.modelStep · prepareRequest', kind: 'control', detail: '模型调用前执行准备钩子。执行服务可以在这里检查取消信号并发布当前活动。', source: loop },
  generate: { title: '调用模型', caption: 'generate', kind: 'run', detail: 'NativeAgentLoop 调用传入的生成函数，等待模型步骤返回。异常会交给收尾钩子并继续向调用方抛出。', source: loop },
  response: { title: '处理模型响应', caption: 'afterResponse', kind: 'control', detail: '模型步骤成功返回后触发响应钩子。调用方可记录这次请求的结束原因。', source: loop },
  finishStep: { title: '结束模型步骤', caption: 'finishStep', kind: 'record', detail: '在 finally 中执行。成功时收到空错误值，失败时收到该步骤捕获的异常。', source: loop },
  beforeTool: { title: '工具开始', caption: 'beforeTool', kind: 'control', detail: '取得本次调用需要的资源后，检查取消信号并触发开始钩子。', source: loop },
  executeTool: { title: '调用工具', caption: 'execute / onProgress', kind: 'run', detail: '工具接收取消信号和进度回调。执行中的进度可通过 onProgress 交还上层。', source: loop },
  afterTool: { title: '工具结束', caption: 'afterTool', kind: 'control', detail: '单个工具进入执行后会在 finally 中触发此钩子，传回该工具的成功或失败信息。', source: loop },
  finishBatch: { title: '结束批次', caption: 'finishBatch', kind: 'record', detail: '批次成功完成并通过取消检查后触发。并行模式等待全部工具结束，遇到未处理的失败则抛出异常。', source: loop },
  restore: { title: '恢复已有会话', caption: 'api.chatConversation', kind: 'entry', detail: '打开已有对话时按会话 ID 读取快照，恢复消息和执行状态。新会话从空输入框开始。', source: chatPane },
  attachment: { title: '粘贴图片', caption: 'api.uploadChatAttachment', kind: 'entry', detail: '粘贴后上传图片，输入框保留占位标记，发送时换成该附件的引用。', source: chatPane },
  submit: { title: '提交本轮输入', caption: 'POST /api/chat/dispatch', kind: 'entry', detail: '携带消息、会话目标与稳定的 submissionId。服务端检查工作区与渠道，重复提交可复用已有回执。', source: agentModule + 'chat-dispatch.service.ts' },
  receipt: { title: '接收执行标识', caption: 'reference.executionId', kind: 'entry', detail: '从派发回执取得执行 ID，读取执行快照，并将当前面板关联到该会话。', source: chatPane },
  stream: { title: '订阅本轮事件', caption: 'useChatStream · EventSource', kind: 'entry', detail: '按执行 ID 订阅 SSE，接收文本增量、状态和快照。已应用的事件序号用来续订。', source: chatStream },
  display: { title: '在 Chat 中展示回复', caption: 'applyChatStreamEvent', kind: 'entry', detail: '按消息 ID 合并流式文本与持久化快照，避免重放同一段文字；用户可以在当前会话继续输入。', source: chatStream },
  reconnect: { title: '断线后继续接收', caption: 'afterSequence', kind: 'entry', detail: '连接中断时按最近应用的序号重连，跳过已处理事件。有限次自动重试后可手动重试。', source: chatStream },
  steering: { title: '排队运行中的插话', caption: 'queueAgentMessage · steering', kind: 'entry', detail: '运行中提交的补充输入先进入队列。当前工具批次结束后，下一次模型请求可以读到它。', source: chatPane },
  visibleTools: { title: '选择本步可见工具', caption: 'native-chat-tools', kind: 'control', detail: '根据当前上下文和已加载的工具组生成本步工具清单，供模型选择。', source: agentModule + 'native-chat-tools.ts' },
  chatPage: { title: '打开 Chat', caption: '/chat', kind: 'entry', detail: '发送消息、回答待确认的问题、在运行时补充指令，或停止当前执行。页面接收执行快照和增量事件。', source: 'apps/web/src/features/chat/chat-pane.tsx', page: '/chat' },
} as const satisfies Record<string, NodeSpec>;

export type NodeId = keyof typeof nodes;

type GridPoint = readonly [column: number, row: number];
export type Point = { x: number; y: number };
export const cardWidth = 284, cardHeight = 140;
const pitchX = 370, pitchY = 214;
function point([column, row]: GridPoint): Point {
  return { x: 180 + column * pitchX, y: 104 + row * pitchY };
}

// Card centres on one sheet. The left column is the client, with the execution
// service in the middle and model / tool hooks to the right.
const grid = {
  restore: [0,0], attachment: [1,0], channels: [2,0], history: [4,0], visibleTools: [5,0],
  chatPage: [0,1], user: [1,1], submit: [2,1], chat: [3,1], context: [4,1],
  prepare: [5,1], generate: [6,1], gateway: [7,1], provider: [8,1],
  display: [0,2], stream: [1,2], receipt: [2,2], results: [4,2], response: [6,2], finishStep: [7,2], answer: [8,2],
  reconnect: [0,3], ask: [1,3], steering: [2,3], cancel: [3,3], finishBatch: [4,3],
  afterTool: [5,3], batch: [6,3], persist: [8,3],
  reports: [0,4], artifact: [1,4], localExec: [4,4], executeTool: [5,4], beforeTool: [6,4], investigate: [7,4], failure: [8,4],
  external: [0,5], runtime: [1,5], lead: [2,5], snapshot: [3,5], catalog: [4,5], dispatch: [5,5], memory: [6,5],
  child: [1,6], privateTool: [2,6], scripts: [3,6], mcp: [4,6],
} satisfies Record<NodeId, GridPoint>;
export function position(id: NodeId) {
  const p = point(grid[id]);
  return { x: p.x - cardWidth / 2, y: p.y - cardHeight / 2 };
}
export const bounds = { width: point([8,0]).x + 180, height: point([0,6]).y + 110 };

type Route = { from: NodeId; to: NodeId; label: string; via: GridPoint[] };
function link(from: NodeId, to: NodeId, label: string, ...via: GridPoint[]): Route {
  return { from, to, label, via };
}
export const links = [
  link('chatPage','user','输入'), link('user','submit','发送'), link('submit','chat','启动或继续'),
  link('chatPage','restore','打开已有会话'), link('attachment','user','附上引用'), link('channels','submit','渠道接入'),
  link('submit','receipt','返回执行 ID'), link('receipt','stream','开始订阅'), link('stream','display','合并事件'),
  link('stream','reconnect','连接中断',[.5,2],[.5,3]), link('reconnect','stream','按序号重连',[0,2.54],[1,2.54]),
  link('chat','context','推进回合'), link('history','context','裁剪历史'), link('visibleTools','context','提供工具定义',[5,.50],[4,.50]),
  link('context','prepare','模型输入'), link('prepare','generate','调用生成函数'), link('generate','gateway','发出请求'), link('gateway','provider','选择模型'),
  link('generate','response','收到响应'), link('response','finishStep','步骤收尾'), link('finishStep','answer','直接作答'),
  link('finishStep','batch','需要工具',[7,3]), link('batch','beforeTool','开始工具调用'), link('beforeTool','executeTool','执行'),
  link('executeTool','afterTool','单次收尾'), link('afterTool','finishBatch','整批完成'), link('finishBatch','results','写入历史'),
  link('results','context','带工具结果进入下一步'),
  link('gateway','stream','onTextDelta · 推送文本增量',[7,.39],[2.43,.39],[2.43,1.63],[1,1.63]),
  link('display','user','继续输入',[.46,2],[.46,1.4],[1,1.4]),
  link('answer','stream','交付最终回复与状态',[8,2.48],[1,2.48]),
  link('answer','persist','保存回合结果'), link('finishStep','failure','步骤异常',[7.56,2],[7.56,4]),
  link('user','steering','运行中补充输入',[1.55,1],[1.55,3]), link('steering','context','下一步前取出',[2,3.46],[3.48,3.46],[3.48,1.48],[4,1.48]),
  link('chat','cancel','用户停止'), link('executeTool','ask','需要用户作答',[5,3.52],[1,3.52]),
  link('ask','submit','携带 questionId 续跑',[1.43,3],[1.43,1.53],[2,1.53]),
  link('executeTool','localExec','执行本机命令'), link('executeTool','investigate','按需调查',[5,4.48],[7,4.48]),
  link('executeTool','memory','按需读写记忆',[5.48,4],[5.48,5]),
  link('executeTool','dispatch','派发后台任务'), link('dispatch','snapshot','捕获任务定义',[5,5.50],[3,5.50]),
  link('catalog','snapshot','读取分配的能力'), link('snapshot','runtime','按定义启动',[3,4.52],[1,4.52]),
  link('runtime','external','外部执行器'), link('runtime','lead','原生协作'),
  link('lead','child','委派子任务',[1.5,5],[1.5,6]), link('child','lead','交付子任务结果',[1,5.52],[2,5.52]),
  link('lead','privateTool','调用私有工具'), link('lead','scripts','运行技能脚本',[2.5,5],[2.5,6]),
  link('lead','mcp','调用 MCP 服务',[2,5.44],[4,5.44]),
  link('runtime','reports','任务交付',[.48,5],[.48,4]), link('reports','artifact','交付附件'),
  link('reports','chat','按交付方式唤起 Chat',[0,3.58],[2.52,3.58],[2.52,1.52],[3,1.52]),
];

// Route through the gutters, clipping the first and last segments to the card borders.
export function routePoints(route: Route): Point[] {
  const points = [point(grid[route.from]), ...route.via.map(point), point(grid[route.to])];
  function border(center: Point, toward: Point): Point {
    const dx = toward.x - center.x, dy = toward.y - center.y;
    const scale = 1 / Math.max(Math.abs(dx) / (cardWidth / 2), Math.abs(dy) / (cardHeight / 2));
    return { x: center.x + dx * scale, y: center.y + dy * scale };
  }
  const last = points.length - 1;
  points[0] = border(points[0]!, points[1]!);
  points[last] = border(points[last]!, points[last - 1]!);
  return points;
}

export function routePath(points: Point[]) {
  let path = 'M' + points[0]!.x + ' ' + points[0]!.y;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1]!, b = points[i]!, c = points[i + 1]!;
    const before = Math.hypot(a.x - b.x, a.y - b.y), after = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(12, before / 2, after / 2);
    path += ' L' + (b.x + (a.x - b.x) * r / before) + ' ' + (b.y + (a.y - b.y) * r / before)
      + ' Q' + b.x + ' ' + b.y + ' ' + (b.x + (c.x - b.x) * r / after) + ' ' + (b.y + (c.y - b.y) * r / after);
  }
  const end = points[points.length - 1]!;
  return path + ' L' + end.x + ' ' + end.y;
}
