import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { expect, it, vi } from 'vitest';
import { ArchitectureCanvas } from './architecture-canvas';
import { architectureDocument } from './diagram';

it('renders configured tools and child Agents and treats config text as data', () => {
  const prompt = '</script><div id="injected">示例标记</div>';
  const configuration: ArchitectureConfiguration = {
    agents: [{
      id: 'chat-agent', name: 'Chat',
      directory: '/agents/chat-agent', prompts: [prompt], skills: [], models: ['provider/chat'],
      tools: [{
        name: 'run_bg_task', description: '按本机配置派发任务',
        parameters: [{ name: 'requirement', type: 'string', required: true }],
      }],
      mcpServers: [{ name: 'docs-mcp', transport: 'stdio' }],
    }, {
      id: 'coder', name: 'coder',
      directory: '/agents/coder', prompts: ['本地 coder 指令'], skills: [], engine: 'claude', model: 'provider/coder',
      subAgents: [
        { name: 'reviewer', description: '检查变更', instructions: '本地审查指令', model: null, skills: [], tools: ['read'] },
        { name: 'investigator', description: '调查实现', instructions: '本地调查指令', model: null, skills: [], tools: ['read'] },
      ],
    }],
  };

  const document = new DOMParser().parseFromString(architectureDocument(configuration), 'text/html');
  expect(document.getElementById('injected')).toBeNull();
  expect(JSON.parse(document.querySelector('#architecture-config')!.textContent!)).toEqual(configuration);
  expect(document.querySelectorAll('script')).toHaveLength(2);

  const script = document.querySelector('script:not([type])')!.textContent!;
  runInNewContext(script, { document, window: { addEventListener() {} } });

  const canvas = document.querySelector('svg')!;
  const chat = canvas.querySelector('[aria-label="Chat 实例"]');
  const coder = canvas.querySelector('[aria-label="coder 实例"]');
  expect(chat?.getAttribute('transform')).toBe('translate(0 338)');
  expect(coder?.getAttribute('transform')).toBe('translate(992 338)');
  expect(chat?.getAttribute('aria-expanded')).toBe('false');
  expect(coder?.getAttribute('aria-expanded')).toBe('false');
  expect(canvas.querySelector('[data-from="后台任务（BG Task）"][data-to="coder 实例"]')).not.toBeNull();
  chat?.dispatchEvent(new MouseEvent('click'));
  canvas.querySelector('[aria-label="coder 实例"]')?.dispatchEvent(new MouseEvent('click'));

  expect(canvas.textContent).toContain('按本机配置派发任务');
  expect(canvas.textContent).toContain('docs-mcp');
  expect(canvas.textContent).toContain('provider/coder');
  expect(canvas.querySelector('[aria-label="reviewer"]')?.getAttribute('aria-expanded')).toBe('false');
  expect(canvas.querySelector('[aria-label="investigator"]')?.getAttribute('aria-expanded')).toBe('false');

  const modal = document.querySelector('dialog')!;
  const showModal = vi.fn();
  Object.defineProperty(modal, 'showModal', { value: showModal });
  canvas.querySelector('[aria-label="Chat 系统提示词"]')!.dispatchEvent(new MouseEvent('click'));
  expect(showModal).toHaveBeenCalledOnce();
  expect(document.querySelector('#detail-body')?.textContent).toBe(prompt);

  canvas.querySelector('[aria-label="run_bg_task"]')!.dispatchEvent(new MouseEvent('click'));
  expect(document.querySelector('#detail-body')?.textContent).toContain('requirement · string · 必填');

  canvas.querySelector('[aria-label="reviewer"]')!.dispatchEvent(new MouseEvent('click'));
  expect(canvas.querySelector('[aria-label="reviewer"]')?.getAttribute('aria-expanded')).toBe('true');
  canvas.querySelector('[aria-label="子 Agent 定义"]')!.dispatchEvent(new MouseEvent('click'));
  expect(document.querySelector('#detail-body')?.textContent).toBe('本地审查指令');

  const view = document.querySelector('#fit')!;
  view.dispatchEvent(new MouseEvent('click'));
  expect(view.textContent).toBe('查看概览');
  expect(canvas.querySelector('[data-from="任务状态快照"][data-to="消息渠道"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="消息渠道"][data-to="CLI"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="任务状态快照"][data-to="CLI"]')).toBeNull();
  expect(canvas.textContent).toContain('GET /api/message-channels/messages/bg-tasks');
  view.dispatchEvent(new MouseEvent('click'));
  expect(canvas.querySelector('[aria-label="coder 实例"]')?.getAttribute('aria-expanded')).toBe('false');
});

it('creates instance nodes only for the agents in the server response', () => {
  const configuration: ArchitectureConfiguration = {
    agents: [{ id: 'chat-agent', name: 'Local Chat', directory: '/agents/chat-agent', prompts: [], skills: [], tools: [], models: [], mcpServers: [] }],
  };
  const document = new DOMParser().parseFromString(architectureDocument(configuration), 'text/html');
  runInNewContext(document.querySelector('script:not([type])')!.textContent!, { document, window: { addEventListener() {} } });
  expect(document.querySelector('[aria-label="Local Chat 实例"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="coder 实例"]')).toBeNull();
});

it('refreshes an open architecture page from the target configuration', async () => {
  vi.useFakeTimers();
  const initial: ArchitectureConfiguration = {
    agents: [{ id: 'coder', name: 'coder', directory: '/agents/coder', prompts: [], skills: [], engine: 'claude', model: null, subAgents: [] }],
  };
  const updated: ArchitectureConfiguration = {
    agents: [{
      ...initial.agents[0], id: 'coder', engine: 'claude', model: null,
      subAgents: [{ name: 'reviewer', description: '', instructions: '审查变更', model: null, skills: [], tools: [] }],
    }],
  };
  const fetchArchitecture = vi.fn(async () => Response.json(updated));
  vi.stubGlobal('fetch', fetchArchitecture);
  const queryClient = new QueryClient();
  const page = render(createElement(QueryClientProvider, { client: queryClient }, createElement(ArchitectureCanvas, { initialData: initial })));
  try {
    const graph = page.getByTitle('Agent 运行架构图');
    expect(graph.getAttribute('srcdoc')).not.toContain('reviewer');
    await act(async () => { await vi.advanceTimersByTimeAsync(5_010); });
    expect(fetchArchitecture).toHaveBeenCalledWith('/api/architecture', expect.objectContaining({ cache: 'no-store' }));
    expect(graph.getAttribute('srcdoc')).toContain('reviewer');
  } finally {
    page.unmount();
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
