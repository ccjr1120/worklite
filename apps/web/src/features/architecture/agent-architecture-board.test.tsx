import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentArchitectureBoard } from './agent-architecture-board';
import { cardWidth, cardHeight, links, nodes, position, routePoints, type NodeId } from './board-data';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children: React.ReactNode }) => <a href={to} {...rest}>{children}</a>,
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('standalone Agent architecture map', () => {
  it('places every node once on a single connected canvas with real source references', () => {
    const ids = Object.keys(nodes) as NodeId[];
    expect(new Set(ids.map(id => JSON.stringify(position(id)))).size).toBe(ids.length);
    const reached = new Set<NodeId>(['chatPage']);
    for (let pass = 0; pass < ids.length; pass++) {
      for (const { from, to } of links) {
        if (reached.has(from) || reached.has(to)) { reached.add(from); reached.add(to); }
      }
    }
    expect(reached.size).toBe(ids.length);
    for (const edge of links) {
      const points = routePoints(edge);
      for (const [i, b] of points.slice(1).entries()) {
        const a = points[i]!;
        expect(a.x === b.x || a.y === b.y).toBe(true);
        for (const id of ids.filter(id => id !== edge.from && id !== edge.to)) {
          const p = position(id);
          const crosses = Math.max(a.x,b.x) > p.x && Math.min(a.x,b.x) < p.x + cardWidth
            && Math.max(a.y,b.y) > p.y && Math.min(a.y,b.y) < p.y + cardHeight;
          expect(crosses, edge.from + ' → ' + edge.to + ' crosses ' + id).toBe(false);
        }
      }
    }
    for (const n of Object.values(nodes)) expect(existsSync(resolve(n.source)),n.source).toBe(true);
  });

  it('moves the viewport without hiding nodes when searching, returning to Chat or fitting the map', () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const { container } = render(<AgentArchitectureBoard />);
    const cards = container.querySelectorAll('[data-node]');
    const canvas = screen.getByLabelText('完整 Agent 架构画布');
    expect(container.querySelector('[data-selected=true]')).toHaveAttribute('data-node', 'chatPage');
    for (const [from,to] of [['chatPage','user'],['user','submit'],['submit','chat'],['chat','context'],['results','context'],['answer','stream'],['stream','display']]) {
      expect(canvas.querySelector(`[data-from="${from}"][data-to="${to}"] path`)).toBeTruthy();
    }
    const initial = canvas.getAttribute('viewBox');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'worklite-skill-runs' } });
    fireEvent.submit(screen.getByRole('search'));
    expect(canvas.getAttribute('viewBox')).not.toBe(initial);
    expect(container.querySelector('[data-selected=true]')).toHaveAttribute('data-node', 'scripts');
    fireEvent.click(screen.getByRole('button', { name: '回到 Chat 起点' }));
    expect(container.querySelector('[data-selected=true]')).toHaveAttribute('data-node', 'chatPage');
    fireEvent.click(screen.getByRole('button', { name: '全图' }));
    expect(container.querySelectorAll('[data-node]')).toHaveLength(cards.length);
    expect(cards.length).toBe(Object.keys(nodes).length);
    expect(screen.getByRole('link', { name: '返回 Agents' })).toHaveAttribute('href', '/agents');
  });
});
