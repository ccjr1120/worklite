import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@/i18n/config';
import { AgentArchitectureBoard } from './agent-architecture-board';
import { nodes, views, type NodeId } from './board-data';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Agent architecture board', () => {
  it('places each edge between visible cards and references existing WorkLite source', () => {
    const visited = new Set<NodeId>();
    for (const view of views) {
      const ids = view.rows.flat().filter((id): id is NodeId => id !== null);
      expect(new Set(ids).size).toBe(ids.length);
      ids.forEach((id) => visited.add(id));
      for (const [from, to] of view.edges) {
        expect(ids).toContain(from);
        expect(ids).toContain(to);
      }
    }
    expect([...visited].sort()).toEqual(Object.keys(nodes).sort());
    for (const node of Object.values(nodes)) expect(existsSync(resolve(node.source)), node.source).toBe(true);
  });

  it('searches across views, follows a relationship and opens the corresponding Web page', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    render(<AgentArchitectureBoard />);
    const details = within(screen.getByRole('region', { name: '节点详情' }));
    const search = screen.getByRole('searchbox', { name: '搜索架构节点' });
    fireEvent.change(search, { target: { value: 'run_sub_agent' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(details.getByRole('heading', { name: '子 Agent' })).toBeVisible();
    expect(screen.getByRole('button', { name: '任务委派' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(details.getByRole('button', { name: '来自 · 主 Agent' }));
    expect(details.getByRole('heading', { name: '主 Agent' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '页面操作' }));
    expect(details.getByRole('link', { name: '打开页面' })).toHaveAttribute('href', '/agents');
    const initial = screen.getByLabelText('缩放比例').textContent;
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    expect(screen.getByLabelText('缩放比例').textContent).not.toBe(initial);
    fireEvent.change(search, { target: { value: 'no-such-architecture-node' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(screen.getByText('没有匹配节点')).toBeVisible();
  });
});
