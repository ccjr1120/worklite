import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentArchitectureBoard } from './agent-architecture-board';
import { branches, nodes, positions, returns, type NodeId } from './board-data';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => <a href={to} {...rest}>{children}</a>,
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('standalone Agent architecture map', () => {
  it('places every node once on a single connected canvas with real source references', () => {
    const ids = Object.keys(nodes) as NodeId[];
    expect([...positions.keys()].sort()).toEqual([...ids].sort());
    expect(new Set([...positions.values()].map(p => [p.x,p.y].join(','))).size).toBe(ids.length);
    expect(branches.map(([,to]) => to).sort()).toEqual(ids.filter(id => id !== 'worklite').sort());
    for (const link of Object.values(returns)) expect(positions.has(link.to)).toBe(true);
    for (const n of Object.values(nodes)) expect(existsSync(resolve(n.source)),n.source).toBe(true);
  });

  it('moves the viewport without hiding nodes when searching, jumping back or fitting the map', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const { container } = render(<AgentArchitectureBoard />);
    const cards = container.querySelectorAll('[data-node]');
    const canvas = screen.getByLabelText('完整 Agent 架构画布');
    const initial = canvas.getAttribute('viewBox');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'worklite-skill-runs' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(canvas.getAttribute('viewBox')).not.toBe(initial);
    expect(container.querySelector('[data-selected=true]')).toHaveAttribute('data-node', 'scripts');
    fireEvent.click(screen.getByRole('button', { name: /带工具结果回到下一步/ }));
    expect(container.querySelector('[data-selected=true]')).toHaveAttribute('data-node', 'context');
    fireEvent.click(screen.getByRole('button', { name: '全图' }));
    expect(container.querySelectorAll('[data-node]')).toHaveLength(cards.length);
    expect(cards.length).toBe(Object.keys(nodes).length);
    expect(screen.getByRole('link', { name: '返回 Agents' })).toHaveAttribute('href', '/agents');
  });
});
