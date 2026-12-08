import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { expect, it, vi } from 'vitest';
import { ArchitectureCanvas } from './architecture-canvas';
import { architectureDocument, viewportKey, viewportMessage } from './diagram';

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
      id: 'coder', name: '代码助手',
      directory: '/agents/coder', prompts: ['本地 coder 指令'], skills: [],
      subAgents: [
        { name: 'reviewer', description: '检查变更', instructions: '本地审查指令', engine: 'codex', model: 'provider/review', skills: [], tools: ['read'] },
        { name: 'scout', description: '调查实现', instructions: '本地调查指令', engine: 'native', model: null, skills: [], tools: ['read'] },
      ],
    }],
  };

  const document = new DOMParser().parseFromString(architectureDocument(configuration), 'text/html');
  expect(document.getElementById('injected')).toBeNull();
  expect(JSON.parse(document.querySelector('#architecture-config')!.textContent!)).toEqual(configuration);
  expect(document.querySelectorAll('script')).toHaveLength(3);

  const script = document.querySelector('script:not([type])')!.textContent!;
  runInNewContext(script, { document, window: { addEventListener() {} } });

  const canvas = document.querySelector('svg')!;
  const chat = canvas.querySelector('[aria-label="Chat 实例"]');
  const coder = canvas.querySelector('[aria-label="代码助手 实例"]');
  expect(chat?.getAttribute('transform')).toBe('translate(0 338)');
  expect(coder?.getAttribute('transform')).toBe('translate(992 338)');
  expect(chat?.getAttribute('aria-expanded')).toBe('false');
  expect(coder?.getAttribute('aria-expanded')).toBe('false');
  expect(canvas.querySelector('[data-from="后台任务（BG Task）"][data-to="代码助手 实例"]')).not.toBeNull();
  chat?.dispatchEvent(new MouseEvent('click'));
  canvas.querySelector('[aria-label="代码助手 实例"]')?.dispatchEvent(new MouseEvent('click'));

  expect(canvas.textContent).toContain('按本机配置派发任务');
  expect(canvas.textContent).toContain('docs-mcp');
  expect(canvas.textContent).toContain('/agents/chat-agent/model.json');
  expect(canvas.querySelector('[aria-label="reviewer"]')?.getAttribute('aria-expanded')).toBe('false');
  expect(canvas.querySelector('[aria-label="scout"]')?.getAttribute('aria-expanded')).toBe('false');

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
  const loopDescriptions = Array.from(canvas.querySelectorAll('[aria-label="Agent Loop"] title'), (title) => title.textContent);
  expect(loopDescriptions.some((description) => description?.includes('Codex App Server'))).toBe(true);
  canvas.querySelector('[aria-label="scout"]')!.dispatchEvent(new MouseEvent('click'));
  const expandedLoopDescriptions = Array.from(canvas.querySelectorAll('[aria-label="Agent Loop"] title'), (title) => title.textContent);
  expect(expandedLoopDescriptions.filter((description) => description?.includes('agentLoop 经 Gateway'))).toHaveLength(3);
  expect(expandedLoopDescriptions.filter((description) => description?.includes('通过绑定的执行引擎'))).toHaveLength(1);

  const view = document.querySelector('#fit')!;
  view.dispatchEvent(new MouseEvent('click'));
  expect(view.textContent).toBe('查看概览');
  expect(canvas.querySelector('[data-from="任务状态快照"][data-to="消息渠道"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="消息渠道"][data-to="CLI"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="任务状态快照"][data-to="CLI"]')).toBeNull();
  expect(canvas.querySelector('[data-from="派发回执"][data-to="回复投递"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="后台任务（BG Task）"][data-to="result"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="call_back"][data-to="result"]')).toBeNull();
  expect(canvas.querySelector('[data-from="silent"][data-to="result"]')).toBeNull();
  expect(canvas.querySelector('[data-from="通知方式"][data-to="silent"]')).not.toBeNull();
  for (const kind of ['note', 'artifact']) {
    expect(canvas.querySelector(`[data-from="回复投递"][data-to="${kind}"]`)).not.toBeNull();
  }
  expect(canvas.querySelector('[data-from="run_sub_agent"][data-to="scout"]')).not.toBeNull();
  const bindings = Array.from(canvas.querySelectorAll('[aria-label="模型绑定"]'));
  const explicit = bindings.find((node) => node.textContent?.includes('reviewer/AGENT.md'));
  const inherited = bindings.find((node) => node.textContent?.includes('沿用 Chat 的模型顺序'));
  expect(explicit).toBeDefined();
  expect(inherited?.textContent).toContain('/agents/chat-agent/model.json');
  explicit?.dispatchEvent(new MouseEvent('click'));
  expect(document.querySelector('#detail-body')?.textContent).toBe('provider/review');
  inherited?.dispatchEvent(new MouseEvent('click'));
  expect(document.querySelector('#detail-body')?.textContent).toBe('provider/chat');
  expect(canvas.textContent).toContain('GET /api/message-channels/messages/bg-tasks');
  expect(canvas.querySelector('[data-from="Gateway API Key"][data-to="Gateway 模型 API"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="WorkLite 登录会话"][data-to="Gateway 密钥管理"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="Gateway 密钥管理"][data-to="Gateway 密钥 API"]')).not.toBeNull();
  expect(canvas.querySelector('[data-from="Gateway 密钥 API"][data-to="Gateway 密钥文件"]')).not.toBeNull();
  view.dispatchEvent(new MouseEvent('click'));
  expect(canvas.querySelector('[aria-label="代码助手 实例"]')?.getAttribute('aria-expanded')).toBe('false');
});

it('creates instance nodes only for the agents in the server response', () => {
  const configuration: ArchitectureConfiguration = {
    agents: [{ id: 'chat-agent', name: 'Local Chat', directory: '/agents/chat-agent', prompts: [], skills: [], tools: [], models: [], mcpServers: [] }],
  };
  const document = new DOMParser().parseFromString(architectureDocument(configuration), 'text/html');
  runInNewContext(document.querySelector('script:not([type])')!.textContent!, { document, window: { addEventListener() {} } });
  expect(document.querySelector('[aria-label="Local Chat 实例"]')).not.toBeNull();
  expect(document.querySelector('[aria-label="代码助手 实例"]')).toBeNull();
});

it('persists the iframe viewport and restores it on configuration refresh and remount', async () => {
  vi.useFakeTimers();
  const initial: ArchitectureConfiguration = {
    agents: [{ id: 'coder', name: '代码助手', directory: '/agents/coder', prompts: [], skills: [], subAgents: [] }],
  };
  const updated: ArchitectureConfiguration = {
    agents: [{
      ...initial.agents[0], id: 'coder',
      subAgents: [{ name: 'reviewer', description: '', instructions: '审查变更', engine: 'native', model: null, skills: [], tools: [] }],
    }],
  };
  const fetchArchitecture = vi.fn(async () => Response.json(updated));
  vi.stubGlobal('fetch', fetchArchitecture);
  const queryClient = new QueryClient();
  const page = render(createElement(QueryClientProvider, { client: queryClient }, createElement(ArchitectureCanvas, { initialData: initial })));
  try {
    const graph = page.getByTitle('Agent 运行架构图') as HTMLIFrameElement;
    expect(graph.getAttribute('srcdoc')).not.toContain('reviewer');
    const viewport = { scale: 1.5, left: 240, top: 100, expanded: ['["代码助手 实例"]'] };
    window.dispatchEvent(new MessageEvent('message', { origin: 'null', data: { type: viewportMessage, viewport } }));
    expect(localStorage.getItem(viewportKey)).toBeNull();
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'null', source: graph.contentWindow, data: { type: viewportMessage, viewport },
    }));
    expect(JSON.parse(localStorage.getItem(viewportKey)!)).toEqual(viewport);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_010); });
    expect(fetchArchitecture).toHaveBeenCalledWith('/api/architecture', expect.objectContaining({ cache: 'no-store' }));
    const refreshed = new DOMParser().parseFromString(graph.srcdoc, 'text/html');
    expect(graph.srcdoc).toContain('reviewer');
    expect(JSON.parse(refreshed.querySelector('#architecture-viewport')!.textContent!)).toEqual(viewport);
    page.unmount();
    const reopened = render(createElement(QueryClientProvider, { client: queryClient }, createElement(ArchitectureCanvas, { initialData: updated })));
    const reopenedGraph = reopened.getByTitle('Agent 运行架构图') as HTMLIFrameElement;
    const reopenedDocument = new DOMParser().parseFromString(reopenedGraph.srcdoc, 'text/html');
    expect(JSON.parse(reopenedDocument.querySelector('#architecture-viewport')!.textContent!)).toEqual(viewport);
    reopened.unmount();
  } finally {
    localStorage.removeItem(viewportKey);
    page.unmount();
    queryClient.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});


it('restores the zoom, pan and expanded branches and publishes viewport changes', () => {
  const configuration: ArchitectureConfiguration = {
    agents: [{ id: 'chat-agent', name: 'Chat', directory: '/chat', prompts: [], skills: [], models: [], tools: [], mcpServers: [] }],
  };
  const viewport = { scale: 1.25, left: 200, top: -40, expanded: ['["Chat 实例"]'] };
  const document = new DOMParser().parseFromString(architectureDocument(configuration, viewport), 'text/html');
  const canvas = document.querySelector('svg')!;
  const postMessage = vi.fn();
  const layout = { width: 800, height: 600 };
  const listeners = new Map<string, () => void>();
  Object.defineProperties(canvas, {
    clientWidth: { get: () => layout.width },
    clientHeight: { get: () => layout.height },
    setPointerCapture: { value: vi.fn() },
  });
  runInNewContext(document.querySelector('script:not([type])')!.textContent!, {
    document, window: { parent: { postMessage }, addEventListener: (name: string, listener: () => void) => listeners.set(name, listener) },
  });

  expect(canvas.getAttribute('viewBox')).toBe('200 -40 640 480');
  expect(canvas.querySelector('[aria-label="Chat 实例"]')?.getAttribute('aria-expanded')).toBe('true');
  layout.width = 1_000;
  listeners.get('resize')?.();
  expect(canvas.getAttribute('viewBox')).toBe('200 -40 800 480');
  expect(postMessage).not.toHaveBeenCalled();

  for (const [type, clientX, clientY] of [['pointerdown', 100, 100], ['pointermove', 150, 75], ['pointerup', 150, 75]] as const) {
    canvas.dispatchEvent(Object.assign(new Event(type), { button: 0, pointerId: 1, clientX, clientY }));
  }
  expect(postMessage).toHaveBeenLastCalledWith({
    type: viewportMessage, viewport: { ...viewport, left: 160, top: -20 },
  }, '*');
  document.querySelector('#plus')?.dispatchEvent(new MouseEvent('click'));
  expect(postMessage.mock.lastCall?.[0].viewport.scale).toBe(1.5625);
});
