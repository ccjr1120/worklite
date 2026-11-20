import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentExecutionView, AgentToolCallView } from '@worklite/contracts';
import '@/i18n/config';
import { AssistantTurn, buildTimeline, ToolCallPanel } from './transcript';

vi.mock('@tanstack/react-router', () => ({ Link: ({ params, search, children }: { params: { agentId: string }; search: { runId: string }; children: React.ReactNode }) => <a href={`/agents/${params.agentId}?runId=${search.runId}`}>{children}</a> }));
afterEach(cleanup);

describe('Agent invocation display', () => {
  it('shows compaction progress even when the last assistant segment is prose', () => {
    render(<AssistantTurn segments={[{ kind: 'message', item: { id: 'm', role: 'assistant', content: '正在检查', createdAt: '' } }]} working contextCompaction={{ id: 'c', status: 'running', round: 1, completed: 2, total: 8 }} markdownEnabled />);
    expect(screen.getByRole('status')).toHaveTextContent('正在压缩对话历史（第 1 轮，2/8 段）');
  });
  it('does not infer a running Agent from a completed launch with missing execution state', () => {
    render(<ToolCallPanel call={{ status: 'completed', agentInvocation: { agentId: 'agent', agentName: 'qcoder', runId: 'air_run', task: '修复任务卡片' } } as AgentToolCallView} />);
    expect(screen.getByText('状态未知')).toBeVisible();
    expect(screen.queryByText('进行中')).not.toBeInTheDocument();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
  });

  it.each(['waiting_for_input', 'paused'] as const)('retains the %s Agent state without showing a completed launch as task completion', (status) => {
    render(<ToolCallPanel call={{ status: 'completed', agentInvocation: { agentId: 'agent', agentName: 'qcoder', runId: 'air_run', task: '修复任务卡片', status } } as AgentToolCallView} />);
    expect(screen.getByText(status === 'paused' ? '已暂停' : '等待输入')).toBeVisible();
    expect(screen.queryByText('已完成')).not.toBeInTheDocument();
  });

  it('renders periodic Agent progress as a feedback card linked to the work record', () => {
    const message = { id: 'progress', role: 'assistant' as const, content: '进展', createdAt: new Date().toISOString(), progressReport: { items: [{ kind: 'agent' as const, id: 'background', title: 'wechat-article', agentId: 'article', runId: 'air_article', task: '撰写趋势文章', status: 'running', progress: '调研：已完成；写作：执行中' }] } };
    render(<AssistantTurn segments={[{ kind: 'message', item: message }]} working={false} markdownEnabled />);
    expect(screen.getByRole('link', { name: '@wechat-article' })).toHaveAttribute('href', '/agents/article?runId=air_article');
    expect(screen.getByRole('link', { name: '@wechat-article' }).parentElement).toHaveTextContent('@wechat-article 撰写趋势文章');
    expect(screen.getByText('进行中')).toBeVisible();
    expect(screen.getByText('调研：已完成；写作：执行中')).toBeVisible();
  });

  it('places a dispatch in a separate timeline message between Chat replies', () => {
    const timeline = buildTimeline({ execution: { messages: [
      { id: 'before', role: 'assistant', content: '已找到资料', createdAt: '2026-11-04T00:00:00Z' },
      { id: 'after', role: 'assistant', content: '另一条回复', createdAt: '2026-11-04T00:00:02Z' },
    ], toolCalls: [{ id: 'dispatch', createdAt: '2026-11-04T00:00:01Z', agentInvocation: { agentId: 'agent', agentName: 'wechat-article', runId: 'air_run', task: '写文章' } }] } as AgentExecutionView, submissions: [], workflowRun: null, receipts: [], question: null, cancelled: false, failed: false });
    expect(timeline.map((entry) => entry.kind)).toEqual(['assistant', 'agentInvocation', 'assistant']);
    expect(timeline[1]).toMatchObject({ kind: 'agentInvocation', call: { agentInvocation: { task: '写文章', runId: 'air_run' } } });
  });

  it.each(['running', 'completed', 'cancelled', 'failed'] as const)('shows the task summary beside @Agent and the actual %s execution status', (status) => {
    render(<ToolCallPanel call={{ status: 'completed', mcpToolName: 'run_agent', agentInvocation: { agentId: 'agent', agentName: 'qcoder', runId: 'air_run', task: '请根据真实热门数据撰写文章，包含 6–8 个分主题项目和趋势判断。', status, phase: 'model' } } as AgentToolCallView} />);
    expect(screen.getByRole('link', { name: '@qcoder' })).toHaveAttribute('href', '/agents/agent?runId=air_run');
    expect(screen.getByRole('link', { name: '@qcoder' }).parentElement).toHaveTextContent('@qcoder 请根据真实热门数据撰写文章，包含 6–8 个分主题项目和趋势判断。');
    expect(screen.getByText(({ running: '进行中', completed: '已完成', cancelled: '已取消', failed: '失败' })[status])).toBeVisible();
    if (status === 'running') expect(screen.getByText('正在分析与处理任务')).toBeVisible();
    else expect(screen.queryByText('正在分析与处理任务')).not.toBeInTheDocument();
    expect(screen.queryByText('Skill 脚本')).not.toBeInTheDocument();
    expect(screen.queryByText(/run_agent/)).not.toBeInTheDocument();
  });

  it('shows the provider failure on the task card and keeps the run link', () => {
    const error = 'HTTP 403: insufficient quota';
    render(<ToolCallPanel call={{ status: 'completed', agentInvocation: { agentId: 'agent', agentName: 'qcoder', runId: 'air_run', task: '修复任务卡片', status: 'failed', error } } as AgentToolCallView} />);
    expect(screen.getByRole('alert')).toHaveTextContent(error);
    expect(screen.getByRole('link', { name: '@qcoder' })).toHaveAttribute('href', '/agents/agent?runId=air_run');
  });

  it('keeps multiline task instructions out of the step line', () => {
    render(<ToolCallPanel call={{ status: 'completed', agentInvocation: { agentId: 'agent', agentName: 'qcoder', runId: 'air_run', task: '## 修复任务卡片\n保留现有改动', status: 'running', phase: 'skill' } } as AgentToolCallView} />);
    expect(screen.getByRole('link', { name: '@qcoder' }).parentElement).toHaveTextContent('@qcoder 修复任务卡片');
    expect(screen.getByText('正在执行工具')).toBeVisible();
    expect(screen.queryByText('保留现有改动')).not.toBeInTheDocument();
  });
});

describe('Agent → Chat transcript events', () => {
  it.each([
    ['result', undefined, '后台任务结果'],
    ['note', 'platform:completed:turn:0', '后台任务完成'],
    ['note', 'platform:cancelled:turn:0', '后台任务取消'],
    ['note', 'platform:failed:turn:0', '后台任务失败'],
  ] as const)('toggles and isolates a background %s (%s)', (format, dedupeKey, heading) => {
    const content = `${heading}\n第二行\n第三行详情`;
    const result = { id: 'terminal', role: 'assistant' as const, content, createdAt: '', agentMessage: {
      executionId: 'worker', agentName: 'Worker', seq: 1, late: format === 'note', format, dedupeKey, payload: { text: content },
    } };
    const reply = { ...result, id: 'chat-reply', content: 'Chat 正文', agentMessage: {
      ...result.agentMessage, executionId: 'chat', agentName: 'Chat', backgroundTaskId: 'chat-turn', format: 'result' as const,
    } };
    const note = { ...result, id: 'note', content: '普通后台通知', agentMessage: {
      ...result.agentMessage, seq: 2, format: 'note' as const, dedupeKey: 'platform:waiting_for_input:turn:0',
    } };
    const outerClick = vi.fn();
    render(
      <div role="presentation" onClick={outerClick}>
        <AssistantTurn segments={[result, reply, note].map((item) => ({ kind: 'message', item }))} executionId="chat" working={false} markdownEnabled={false} />
      </div>,
    );
    const toggle = screen.getByRole('button', { name: /第三行详情/ });
    const preview = screen.getByText(/第三行详情/);
    const ordinaryReply = screen.getByText('Chat 正文');
    const ordinaryNote = screen.getByText('普通后台通知');
    expect(screen.getAllByRole('button')).toEqual([toggle]);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(preview).toHaveClass('line-clamp-2');
    expect(preview.parentElement).toHaveClass('text-muted-foreground');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/第三行详情/)).not.toHaveClass('line-clamp-2');
    expect(screen.getByText('Chat 正文')).toBe(ordinaryReply);
    expect(screen.getByText('普通后台通知')).toBe(ordinaryNote);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/第三行详情/)).toHaveClass('line-clamp-2');
    expect(outerClick).not.toHaveBeenCalled();
  });

  it('keeps result links usable in the expanded Markdown', async () => {
    const url = 'https://example.com/report';
    const content = `[查看报告](${url})`;
    const result = { id: 'result', role: 'assistant' as const, content, createdAt: '', agentMessage: {
      executionId: 'worker', agentName: 'Worker', seq: 1, late: false, format: 'result' as const, payload: { text: content },
    } };
    render(<AssistantTurn segments={[{ kind: 'message', item: result }]} executionId="chat" working={false} markdownEnabled />);
    const toggle = screen.getByRole('button', { name: /查看报告/ });
    expect(screen.getAllByRole('button')).toEqual([toggle]);
    fireEvent.click(toggle);
    const link = await screen.findByText('查看报告', { selector: '[data-streamdown="link"]' });
    fireEvent.click(link);
    expect(screen.getByText(url)).toBeVisible();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(link).not.toBeInTheDocument();
    expect(screen.queryByText(url)).not.toBeInTheDocument();
  });

  it('groups concurrent executions separately and renders structured progress instead of prose', () => {
    const message = (id: string, executionId: string, agentName: string, seq: number) => ({ id, role: 'assistant' as const, content: '事件内容', createdAt: '2026-11-13T10:00:00Z', agentMessage: { agentName, executionId, seq, late: false, format: 'note' as const, payload: { text: '事件内容' } } });
    const first = message('one', 'worker-one', 'AgentOne', 1);
    const second = message('two', 'worker-two', 'AgentTwo', 1);
    const progress = { ...message('three', 'worker-one', 'AgentOne', 2), content: '不应显示的模型自述', progressReport: { items: [{ kind: 'task' as const, id: 'task', title: '任务', status: 'running', stage: '验证', progress: '构建完成' }] } };
    const { container } = render(<AssistantTurn segments={[first, second, progress].map((item) => ({ kind: 'message', item }))} working={false} markdownEnabled={false} />);
    const one = container.querySelector('details[data-agent-execution-id="worker-one"]');
    const two = container.querySelector('details[data-agent-execution-id="worker-two"]');
    expect(one).toHaveTextContent('AgentOne'); expect(one).toHaveTextContent('构建完成');
    expect(two).toHaveTextContent('AgentTwo'); expect(two).not.toHaveTextContent('构建完成');
    expect(screen.queryByText('不应显示的模型自述')).not.toBeInTheDocument();
  });
});
