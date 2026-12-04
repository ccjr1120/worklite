import { runInNewContext } from 'node:vm';
import type { ArchitectureConfiguration } from '@worklite/contracts';
import { expect, it, vi } from 'vitest';
import { architectureDocument } from './diagram';

it('renders configured tools and child Agents and treats config text as data', () => {
  const prompt = '</script><div id="injected">示例标记</div>';
  const configuration: ArchitectureConfiguration = {
    chat: {
      directory: '/agents/chat-agent', prompts: [prompt], skills: [], models: ['provider/chat'],
      tools: [{
        name: 'run_bg_task', description: '按本机配置派发任务',
        parameters: [{ name: 'requirement', type: 'string', required: true }],
      }],
      mcpServers: [{ name: 'docs-mcp', transport: 'stdio' }],
    },
    coder: {
      directory: '/agents/coder', prompts: ['本地 coder 指令'], skills: [], engine: 'claude', model: 'provider/coder',
      subAgents: [{ name: 'reviewer', description: '检查变更', instructions: '本地审查指令', model: null, skills: [], tools: ['read'] }],
    },
  };

  const document = new DOMParser().parseFromString(architectureDocument(configuration), 'text/html');
  expect(document.getElementById('injected')).toBeNull();
  expect(JSON.parse(document.querySelector('#architecture-config')!.textContent!)).toEqual(configuration);
  expect(document.querySelectorAll('script')).toHaveLength(2);

  const script = document.querySelector('script:not([type])')!.textContent!;
  runInNewContext(script, { document, window: { addEventListener() {} } });

  const canvas = document.querySelector('svg')!;
  expect(canvas.textContent).toContain('按本机配置派发任务');
  expect(canvas.textContent).toContain('docs-mcp');
  expect(canvas.textContent).toContain('provider/coder');
  expect(canvas.querySelector('[aria-label="reviewer"]')?.getAttribute('aria-expanded')).toBe('false');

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
});
