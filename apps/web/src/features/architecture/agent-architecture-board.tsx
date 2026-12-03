import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ArrowUpRight, Boxes, CircleDot, FileCode2, Focus, GitBranch, LogIn, Maximize, Minus, Minimize, Plus, Search } from 'lucide-react';
import { WorkspaceChrome } from '@/components/workspace/workspace-chrome';
import { PageHeading } from '@/components/page-heading';
import { nodes, views, type NodeId, type NodeSpec } from './board-data';
import './board.css';

const W = 198, H = 84, GAP_X = 54, GAP_Y = 54, PAD = 30;
const kinds = {
  entry: { label: '入口', icon: LogIn },
  control: { label: '编排', icon: GitBranch },
  run: { label: '执行', icon: Boxes },
  record: { label: '结果', icon: CircleDot },
};
type Point = { x: number; y: number };
type Zoom = 'auto' | 'fit' | number;

export function AgentArchitectureBoard() {
  const [section, setSection] = useState(0);
  const [selected, setSelected] = useState<NodeId>('chat');
  const [query, setQuery] = useState('');
  const [matchesLabel, setMatchesLabel] = useState('');
  const [zoom, setZoom] = useState<Zoom>('auto');
  const [size, setSize] = useState({ width: 1000, height: 360 });
  const [fullscreen, setFullscreen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; left: number; top: number } | null>(null);
  const [jump, setJump] = useState(0);
  const lastMatch = useRef<{ query: string; index: number } | null>(null);
  const arrow = useId();
  const view = views[section]!;
  const positions = new Map<NodeId, Point>();
  view.rows.forEach((row, y) => row.forEach((id, x) => {
    if (id) positions.set(id, { x: PAD + x * (W + GAP_X), y: PAD + y * (H + GAP_Y) });
  }));
  const cols = Math.max(...view.rows.map((row) => row.length));
  const width = PAD * 2 + cols * (W + GAP_X) - GAP_X;
  const height = PAD * 2 + view.rows.length * (H + GAP_Y) - GAP_Y;
  const fit = Math.min(size.width / width, size.height / height, 1.35);
  const scale = typeof zoom === 'number' ? zoom : zoom === 'fit' ? fit : Math.max(.85, Math.min(1.12, fit));
  const info: NodeSpec = nodes[selected];
  const selectedButton = useRef<HTMLButtonElement>(null);
  const connected = view.edges.flatMap(([from, to]) => from === selected ? [to] : to === selected ? [from] : []);

  useLayoutEffect(() => {
    const area = viewport.current;
    if (!area) return;
    const measure = () => {
      if (area.clientWidth && area.clientHeight) setSize({ width: area.clientWidth, height: area.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === container.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  // Search and relationship links can select a card outside the visible part of a zoomed board.
  useLayoutEffect(() => {
    if (!jump || !viewport.current || !selectedButton.current) return;
    const area = viewport.current;
    const card = selectedButton.current.getBoundingClientRect();
    const frame = area.getBoundingClientRect();
    area.scrollLeft += card.left - frame.left + (card.width - area.clientWidth) / 2;
    area.scrollTop += card.top - frame.top + (card.height - area.clientHeight) / 2;
  }, [jump]);

  function switchView(index: number) {
    setSection(index);
    setSelected(views[index]!.rows.flat().find((id): id is NodeId => id !== null)!);
    setZoom('auto');
    setMatchesLabel('');
    lastMatch.current = null;
    if (viewport.current) {
      viewport.current.scrollLeft = 0;
      viewport.current.scrollTop = 0;
    }
  }

  function selectCard(id: NodeId) {
    setSelected(id);
    setJump((n) => n + 1);
  }

  function findNode() {
    const needle = query.trim().toLowerCase();
    if (!needle) return;
    const matches = (Object.keys(nodes) as NodeId[]).filter((id) => {
      const node = nodes[id];
      return [node.title, node.caption, node.detail, node.source].some((s) => s.toLowerCase().includes(needle));
    });
    if (!matches.length) { setMatchesLabel('没有匹配节点'); return; }
    const previous = lastMatch.current;
    const index = previous?.query === needle ? (previous.index + 1) % matches.length : 0;
    const id = matches[index]!;
    if (!positions.has(id)) setSection(views.findIndex((v) => v.rows.some((row) => row.includes(id))));
    lastMatch.current = { query: needle, index };
    setMatchesLabel(`${index + 1} / ${matches.length}`);
    selectCard(id);
  }

  function changeZoom(amount: number) {
    setZoom(Math.max(.35, Math.min(2, Math.round((scale + amount) * 100) / 100)));
    setJump((n) => n + 1);
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === container.current) await document.exitFullscreen();
      else await container.current?.requestFullscreen();
    } catch { setMatchesLabel('当前环境无法进入全屏'); }
  }

  return <div className="arch-page">
    <WorkspaceChrome crumbs={[{ label: 'Agents', to: '/agents' }, { label: '架构图' }]} />
    <PageHeading title="Agent 运行架构" />
    <div ref={container} className="arch-board">
      <div className="arch-toolbar">
        <div className="arch-sections" role="group" aria-label="架构视图">
          {views.map((v, i) => <button key={v.title} type="button" aria-pressed={i === section} onClick={() => switchView(i)}>{v.title}</button>)}
        </div>
        <form role="search" className="arch-search" onSubmit={(event) => { event.preventDefault(); findNode(); }}>
          <input type="search" aria-label="搜索架构节点" placeholder="搜索节点或源码…" value={query} onChange={(event) => { setQuery(event.target.value); setMatchesLabel(''); lastMatch.current = null; }} />
          <button type="submit" aria-label="查找下一个匹配节点"><Search size={16} /></button>
        </form>
        {matchesLabel && <output className="arch-feedback" aria-live="polite">{matchesLabel}</output>}
      </div>
      <div className="arch-canvas-heading"><div><h2>{view.title}</h2><p>{view.description}</p></div>
        <div className="arch-controls" role="group" aria-label="画布控制">
          <button type="button" aria-label="缩小" title="缩小" disabled={scale <= .35} onClick={() => changeZoom(-.15)}><Minus /></button>
          <output aria-label="缩放比例">{Math.round(scale * 100)}%</output>
          <button type="button" aria-label="放大" title="放大" disabled={scale >= 2} onClick={() => changeZoom(.15)}><Plus /></button>
          <button type="button" aria-label="适配画布" title="适配画布" onClick={() => setZoom('fit')}><Focus /></button>
          {document.fullscreenEnabled && <button type="button" aria-label={fullscreen ? '退出全屏' : '全屏'} title={fullscreen ? '退出全屏' : '全屏'} onClick={() => void toggleFullscreen()}>{fullscreen ? <Minimize /> : <Maximize />}</button>}
        </div>
      </div>
      <div ref={viewport} className="arch-viewport" aria-label={view.title + '关系图'} role="region"
        onPointerDown={(event) => {
          if (event.pointerType !== 'mouse' || event.button !== 0 || (event.target as Element).closest('button')) return;
          const el = event.currentTarget;
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop };
          el.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.id !== event.pointerId) return;
          event.currentTarget.scrollLeft = start.left + start.x - event.clientX;
          event.currentTarget.scrollTop = start.top + start.y - event.clientY;
        }}
        onLostPointerCapture={() => { drag.current = null; }}>
        <div className="arch-stage" style={{ width: width * scale, height: height * scale }}>
          <div className="arch-world" style={{ width, height, transform: `scale(${scale})` }}>
            <svg width={width} height={height} className="arch-wires" aria-hidden="true">
              <defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" /></marker></defs>
              {view.edges.map(([from, to]) => {
                const a = positions.get(from)!, b = positions.get(to)!;
                const dx = Math.sign(b.x - a.x), dy = Math.sign(b.y - a.y);
                return <line key={from + to} x1={a.x + W / 2 + dx * W / 2} y1={a.y + H / 2 + dy * H / 2}
                  x2={b.x + W / 2 - dx * (W / 2 + 3)} y2={b.y + H / 2 - dy * (H / 2 + 3)}
                  data-active={from === selected || to === selected} markerEnd={`url(#${arrow})`} />;
              })}
            </svg>
            {[...positions].map(([id, point]) => {
              const node = nodes[id], kind = kinds[node.kind], Icon = kind.icon;
              return <button key={id} type="button" className="arch-node" data-kind={node.kind}
                aria-pressed={id === selected} ref={id === selected ? selectedButton : undefined}
                onClick={() => setSelected(id)} style={{ left: point.x, top: point.y, width: W, height: H }}>
                <span className="arch-node-title"><Icon aria-hidden="true" size={17} />{node.title}</span>
                <span className="arch-caption">{node.caption}</span>
              </button>;
            })}
          </div>
        </div>
      </div>
      <section aria-label="节点详情" className="arch-detail">
        <div className="arch-detail-head"><span className="arch-kind" data-kind={info.kind}>{kinds[info.kind].label}</span><h3>{info.title}</h3>
          {info.page && <Link to={info.page}>打开页面 <ArrowUpRight size={14} /></Link>}</div>
        <p>{info.detail}</p>
        <div className="arch-source"><FileCode2 size={15} aria-label="源码" /><code>{info.source}</code></div>
        <div className="arch-relations">{connected.map((id) => <button key={id} type="button" onClick={() => selectCard(id)}>
          {view.edges.some(([from, to]) => from === selected && to === id) ? '流向' : '来自'} · {nodes[id].title}</button>)}</div>
      </section>
    </div>
  </div>;
}
