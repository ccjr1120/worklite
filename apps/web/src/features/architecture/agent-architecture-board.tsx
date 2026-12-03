import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ArrowLeft, ArrowUpRight, Focus, Maximize, Minus, Plus, Search } from 'lucide-react';
import { bounds, links, routePath, routePoints, cardHeight, cardWidth, nodes, position, type NodeId, type NodeSpec } from './board-data';
import './board.css';

type Camera = { x: number; y: number; k: number };
type Point = { x: number; y: number };
const ids = (Object.keys(nodes) as NodeId[]).sort((a, b) => {
  if (a === 'chatPage' || b === 'chatPage') return Number(b === 'chatPage') - Number(a === 'chatPage');
  return position(a).y - position(b).y || position(a).x - position(b).x;
});
const colors = { entry: '#347963', control: '#176654', run: '#755590', record: '#986523' };
const origin = position('chatPage');
const paths = links.map(link => {
  const points = routePoints(link);
  const horizontal = points.slice(1).map((end, i) => ({ start: points[i]!, end }))
    .filter(({ start, end }) => start.y === end.y)
    .sort((a,b) => Math.abs(b.end.x-b.start.x) - Math.abs(a.end.x-a.start.x))[0];
  const labelPoint = horizontal && Math.abs(horizontal.end.x-horizontal.start.x) > link.label.length * 13 + 12
    ? { x: (horizontal.start.x + horizontal.end.x) / 2, y: horizontal.start.y - 7 } : null;
  return { ...link, d: routePath(points), labelPoint };
});
function openingView(width: number, height: number): Camera {
  const k = clamp(Math.min(width / 1810, height / 950), .65, 1);
  return { x: width / (2 * k), y: Math.max(origin.y + cardHeight / 2, height / (2 * k)), k };
}
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

function zoomAt(cam: Camera, factor: number, anchor: Point): Camera {
  const k = clamp(cam.k * factor, .035, 2.5);
  return { x: cam.x + anchor.x * (1 / cam.k - 1 / k), y: cam.y + anchor.y * (1 / cam.k - 1 / k), k };
}

export function AgentArchitectureBoard() {
  const paper = useRef<SVGSVGElement>(null);
  const board = useRef<HTMLElement>(null);
  const mini = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 980, h: 650 });
  const [cam, setCam] = useState<Camera>(() => openingView(980, 650));
  const [selected, setSelected] = useState<NodeId>('chatPage');
  const [query, setQuery] = useState('');
  const [feedback, setFeedback] = useState('');
  const searchIndex = useRef(-1);
  const pointers = useRef(new Map<number, Point>());
  const marker = useId();
  const fit = Math.min(size.w / bounds.width, size.h / bounds.height) * .96;
  const w = size.w / cam.k, h = size.h / cam.k;
  const cx = clamp(cam.x, Math.min(bounds.width, w) / 2, bounds.width - Math.min(bounds.width, w) / 2);
  const cy = clamp(cam.y, Math.min(bounds.height, h) / 2, bounds.height - Math.min(bounds.height, h) / 2);
  const camera = useRef(cam);
  useLayoutEffect(() => { camera.current = { x: cx, y: cy, k: cam.k }; }, [cx, cy, cam.k]);

  useLayoutEffect(() => {
    const svg = paper.current!;
    let initialized = false;
    const resize = () => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      setSize({ w: rect.width, h: rect.height });
      if (!initialized) {
        initialized = true;
        setCam(openingView(rect.width, rect.height));
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const svg = paper.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = camera.current;
      const box = svg.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1;
      if (e.ctrlKey || e.metaKey) {
        setCam(zoomAt(v, Math.exp(-clamp(e.deltaY * unit, -300, 300) / 300),
          { x: e.clientX - box.left - box.width / 2, y: e.clientY - box.top - box.height / 2 }));
      } else {
        setCam({ ...v, x: v.x + (e.shiftKey ? e.deltaY : e.deltaX) * unit / v.k, y: v.y + (e.shiftKey ? 0 : e.deltaY) * unit / v.k });
      }
    };
    svg.addEventListener('wheel', wheel, { passive: false });
    return () => svg.removeEventListener('wheel', wheel);
  }, []);

  function go(id: NodeId) {
    const p = position(id);
    setSelected(id);
    setCam({ x: p.x + cardWidth / 2, y: p.y + cardHeight / 2, k: Math.max(.85, cam.k) });
  }
  function search() {
    const term = query.trim().toLowerCase();
    if (!term) return;
    const matches = ids.filter(id => [nodes[id].title, nodes[id].caption, nodes[id].detail, nodes[id].source].some(s => s.toLowerCase().includes(term)));
    if (!matches.length) { setFeedback('没有匹配节点'); return; }
    searchIndex.current = (searchIndex.current + 1) % matches.length;
    go(matches[searchIndex.current]!);
    setFeedback(`${searchIndex.current + 1} / ${matches.length}`);
  }
  function fitAll() { setCam({ x: bounds.width / 2, y: bounds.height / 2, k: fit }); }
  function zoom(factor: number) { setCam(zoomAt(camera.current, factor, { x: 0, y: 0 })); }

  return <main ref={board} className="atlas">
    <header className="atlas-head"><Link to="/agents" aria-label="返回 Agents"><ArrowLeft size={18} /></Link>
      <h1>WorkLite Agent Server 架构图</h1></header>
    <nav className="atlas-bar" aria-label="画布控制">
      <label>定位 <select value={selected} onChange={e => go(e.target.value as NodeId)}>{ids.map(id => <option key={id} value={id}>{nodes[id].title}</option>)}</select></label>
      <button onClick={() => { setCam(openingView(size.w, size.h)); setSelected('chatPage'); }}>回到 Chat 起点</button>
      <button onClick={fitAll}><Focus />全图</button>
      <button aria-label="缩小" onClick={() => zoom(1 / 1.25)}><Minus /></button><output aria-label="缩放比例">{Math.round(cam.k * 100)}%</output>
      <button aria-label="放大" onClick={() => zoom(1.25)}><Plus /></button>
      {document.fullscreenEnabled && <button aria-label="切换全屏" onClick={() => {
        const action = document.fullscreenElement ? document.exitFullscreen() : board.current?.requestFullscreen();
        action?.catch(() => setFeedback('无法切换全屏'));
      }}><Maximize /></button>}
      <form role="search" onSubmit={e => { e.preventDefault(); search(); }}>
        <input aria-label="搜索全图" type="search" placeholder="搜索节点、命令或源码…" value={query} onChange={e => { setQuery(e.target.value); searchIndex.current = -1; setFeedback(''); }} />
        <button aria-label="下一个匹配"><Search /></button><output aria-live="polite">{feedback}</output>
      </form>
    </nav>
    <div className="atlas-field" data-overview={cam.k < .48}>
      <svg ref={paper} className="atlas-paper" aria-label="完整 Agent 架构画布" viewBox={`${cx - w / 2} ${cy - h / 2} ${w} ${h}`}
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest('a,button')) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        }}
        onPointerMove={e => {
          const old = pointers.current.get(e.pointerId);
          if (!old) return;
          const next = { x: e.clientX, y: e.clientY }, v = camera.current;
          const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1];
          pointers.current.set(e.pointerId, next);
          if (other) {
            const before = Math.hypot(old.x - other.x, old.y - other.y), after = Math.hypot(next.x - other.x, next.y - other.y);
            const rect = e.currentTarget.getBoundingClientRect();
            if (before && after) setCam(zoomAt(v, after / before, { x: other.x - rect.left - rect.width / 2, y: other.y - rect.top - rect.height / 2 }));
          } else setCam({ ...v, x: v.x + (old.x - next.x) / v.k, y: v.y + (old.y - next.y) / v.k });
        }}
        onLostPointerCapture={e => pointers.current.delete(e.pointerId)}>
        <defs><marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L10 5L0 10Z" fill="context-stroke" /></marker></defs>
        {paths.map(edge => <g key={edge.from + '-' + edge.to} data-from={edge.from} data-to={edge.to}>
          <title>{nodes[edge.from].title} → {nodes[edge.to].title} · {edge.label}</title>
          <path d={edge.d} stroke={colors[nodes[edge.to].kind]} strokeWidth="2" fill="none" markerEnd={`url(#${marker})`} />
          {edge.labelPoint && <text {...edge.labelPoint} textAnchor="middle" className="atlas-edge-label">{edge.label}</text>}
        </g>)}
        {ids.map(id => {
          const n: NodeSpec = nodes[id], pos = position(id);
          return <foreignObject key={id} x={pos.x} y={pos.y} width={cardWidth} height={cardHeight}>
            <article className={'atlas-card atlas-' + n.kind} data-selected={selected === id} data-node={id}>
              <h2><button title={'定位到' + n.title} onClick={() => go(id)}>{n.title}</button></h2><code>{n.caption}</code><p>{n.detail}</p>
              <footer><small title={n.source}>{n.source.split('/').pop()}</small>
                {n.page && <Link to={n.page} aria-label={'打开' + n.title}><ArrowUpRight size={15} /></Link>}
              </footer>
            </article></foreignObject>;
        })}
      </svg>
      <div className="atlas-mini"><span>全图导航</span>
        <svg ref={mini} viewBox={`0 0 ${bounds.width} ${bounds.height}`} aria-label="点击缩略图定位" onPointerDown={e => {
          const matrix = mini.current?.getScreenCTM();
          if (!matrix) return;
          const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse());
          setCam({ ...camera.current, x: p.x, y: p.y });
        }}>
          {paths.map(edge => <path key={edge.from + '-' + edge.to} d={edge.d} fill="none" stroke="#849a90" strokeWidth="6" />)}
          {ids.map(id => <rect key={id} {...position(id)} width={cardWidth} height={cardHeight} rx="12" fill={colors[nodes[id].kind]} />)}
          <rect x={cx-w/2} y={cy-h/2} width={w} height={h} fill="#c9802b23" stroke="#ba620d" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
    </div>
  </main>;
}
