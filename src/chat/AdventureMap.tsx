import { useMemo } from 'react';
import { Background, BaseEdge, Controls, EdgeLabelRenderer, getBezierPath, Handle, MarkerType, Position, ReactFlow, type Edge, type EdgeProps, type Node, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { AdventurePage, Problem } from '../../core/adventure';

type PageNode = Node<{ page: AdventurePage; start: boolean; problems: string[] }>;

function PageCard({ data: { page, start, problems } }: NodeProps<PageNode>) {
  return <div className={`map-page${start ? ' start' : ''}${page.ending ? ' ending' : ''}${problems.length ? ' unfinished' : ''}`} title={problems.join('\n') || `Open ${page.title}`}>
    <Handle type="target" position={Position.Top} />
    <b>{page.title}</b>
    <small>{problems.length ? 'Unfinished' : start ? 'Start' : page.ending ? 'Ending' : `${page.choices.length} ${page.choices.length === 1 ? 'choice' : 'choices'}`}</small>
    <Handle type="source" position={Position.Bottom} />
  </div>;
}
type ChoiceEdge = Edge<{ dy: number }>;

function ChoiceLine({ data, label, markerEnd, ...at }: EdgeProps<ChoiceEdge>) {
  const [path, x, y] = getBezierPath(at);
  return <>
    <BaseEdge id={at.id} path={path} markerEnd={markerEnd} />
    {label && <EdgeLabelRenderer><div className="map-choice" style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y + (data?.dy ?? 0)}px)` }}>{label}</div></EdgeLabelRenderer>}
  </>;
}
const nodeTypes = { page: PageCard };
const edgeTypes = { choice: ChoiceLine };
const WIDTH = 210, HEIGHT = 170;

/** Rows are choices from the start. Pages no path leads to sit in a last row of their own. */
function layout(pages: AdventurePage[], problems: Problem[]) {
  const deepest = Math.max(0, ...pages.map((p) => p.steps ?? 0));
  const rows: AdventurePage[][] = Array.from({ length: deepest + 2 }, () => []);
  for (const page of pages) rows[page.steps ?? deepest + 1].push(page);
  const x = new Map<string, number>();
  for (const row of rows) {
    // Under the pages that lead here, so lines cross less.
    const pull = (page: AdventurePage) => {
      const parents = pages.filter((p) => x.has(p.id) && p.choices.some((c) => c.to === page.id));
      return parents.length ? parents.reduce((sum, p) => sum + x.get(p.id)!, 0) / parents.length : 0;
    };
    const order = row.map((page) => ({ page, at: pull(page) })).sort((a, b) => a.at - b.at);
    order.forEach(({ page }, i) => x.set(page.id, (i - (order.length - 1) / 2) * WIDTH));
  }
  const nodes: PageNode[] = rows.flatMap((row, y) => row.map((page) => ({
    id: page.id, type: 'page', position: { x: x.get(page.id)!, y: y * HEIGHT },
    data: { page, start: page === pages[0], problems: problems.filter((p) => p.path === page.path).map((p) => p.text) },
  })));
  const steps = new Map(pages.map((p) => [p.id, p.steps ?? deepest + 1]));
  // Labels sit halfway along their line. Where two would touch, the later one moves up or down a row.
  const placed: { x: number; y: number; w: number }[] = [];
  const lane = (from: string, to: string, label: string) => {
    const x0 = (x.get(from)! + x.get(to)!) / 2, y0 = (steps.get(from)! + steps.get(to)!) * HEIGHT / 2, w = label.length * 6.2 + 12;
    const dy = [0, 22, -22, 44, -44].find((d) => placed.every((p) => Math.abs(p.y - y0 - d) >= 20 || Math.abs(p.x - x0) >= (p.w + w) / 2)) ?? 0;
    placed.push({ x: x0, y: y0 + dy, w });
    return dy;
  };
  const short = (text: string) => text.length > 24 ? `${text.slice(0, 23)}…` : text;
  const edges: ChoiceEdge[] = pages.flatMap((page) => page.choices.flatMap(({ text, to }, i) => to ? [{
    id: `${page.id}:${i}`, type: 'choice', source: page.id, target: to, label: short(text), data: { dy: lane(page.id, to, short(text)) },
    className: steps.get(to)! <= steps.get(page.id)! ? 'goes-back' : '',
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  }] : []));
  return { nodes, edges };
}

export function AdventureMap({ pages, problems, open }: { pages: AdventurePage[]; problems: Problem[]; open: (path: string) => void }) {
  const { nodes, edges } = useMemo(() => layout(pages, problems), [pages, problems]);
  return <div className="adventure-map">
    <ReactFlow key={pages.length} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} fitView fitViewOptions={{ maxZoom: 1, padding: 0.15 }} minZoom={0.1}
      proOptions={{ hideAttribution: true }} nodesDraggable={false} nodesConnectable={false} onNodeClick={(_e, node) => open(node.data.page.path)}>
      <Background gap={24} size={1} />
      <Controls showInteractive={false} />
    </ReactFlow>
    {problems.length > 0 && <aside aria-label="To finish">
      <h3>To finish</h3>
      {problems.map((p, i) => <button key={i} onClick={() => open(p.path)}><b>{p.title}</b><span>{p.text}</span></button>)}
    </aside>}
  </div>;
}
