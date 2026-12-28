// The map of an adventure book, and the page editor beside it. Dragging a page moves it, drawing a
// line makes a choice, and clicking a page opens it for writing.
import { useEffect, useMemo, useRef } from 'react';
import { Background, BaseEdge, Controls, EdgeLabelRenderer, getBezierPath, Handle, MarkerType, Panel, Position, ReactFlow, useNodesState, type Edge, type EdgeProps, type Node, type NodeProps, type OnConnectEnd, type ReactFlowInstance } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { pageChoices, placePages, PAGE_GAP, type AdventurePage, type Choice, type Point, type Problem } from '../../core/adventure';
import { api } from '../app/api';
import { ask } from '../app/Prompt';
import { useStore } from '../app/store';
import { Icon } from './Icon';
import { report } from './session';

type PageNode = Node<{ page: AdventurePage; start: boolean; open: boolean; problems: string[] }>;
type ChoiceEdge = Edge<{ dy: number; path: string; index: number }>;

/** Lines change the open page, so they are saved and locked exactly like typing in it. */
async function editChoices(path: string, change: (choices: Choice[]) => Choice[]) {
  await useStore.getState().select(path, 'doc');
  const { doc, storyLocked, setMeta, toast } = useStore.getState();
  if (doc?.path !== path || storyLocked) return false;
  if (doc.meta.status === 'Locked') {
    toast('This page is locked. Unlock it in Studio to change it.');
    return false;
  }
  const choices = change(pageChoices(doc.meta));
  setMeta({ choices, ...(choices.length && { ending: undefined }) });
  return true;
}

/** The page editor is rebuilt for each page, so its fields can take a few frames to appear. */
function focusIn(selector: string, frames = 30) {
  requestAnimationFrame(() => {
    const field = document.querySelector<HTMLElement>(`.map-editor ${selector}`);
    if (field) field.focus();
    else if (frames) focusIn(selector, frames - 1);
  });
}

async function write(path: string) {
  await useStore.getState().select(path, 'doc');
  focusIn('.ProseMirror');
}

async function nameChoice(path: string, index: number) {
  await useStore.getState().select(path, 'doc');
  focusIn(`[aria-label="Choice ${index + 1}"]`);
}

/** Unlinks the page but keeps the words, so a line can be drawn again without retyping them. */
const removeLine = (path: string, index: number) => void editChoices(path, (choices) =>
  choices.flatMap((c, i) => i !== index ? [c] : c.text.trim() ? [{ text: c.text }] : [])).catch(report);

function PageCard({ data: { page, start, open, problems } }: NodeProps<PageNode>) {
  return <div className={`map-page${start ? ' start' : ''}${page.ending ? ' ending' : ''}${problems.length ? ' unfinished' : ''}${open ? ' open' : ''}`} title={problems.join('\n') || undefined}>
    <Handle type="target" position={Position.Top} />
    <b>{page.title}</b>
    <small>{problems.length ? 'Unfinished' : start ? 'Start' : page.ending ? 'Ending' : `${page.choices.length} ${page.choices.length === 1 ? 'choice' : 'choices'}`}</small>
    <Handle type="source" position={Position.Bottom} title="Drag to another page" />
  </div>;
}

function ChoiceLine({ data, label, markerEnd, ...at }: EdgeProps<ChoiceEdge>) {
  const [path, x, y] = getBezierPath(at);
  const { dy, path: page, index } = data!;
  return <>
    <BaseEdge id={at.id} path={path} markerEnd={markerEnd} />
    <EdgeLabelRenderer><div className="map-choice nodrag nopan" style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y + dy}px)` }}>
      <button title="Change the words" onClick={() => void nameChoice(page, index)}>{label || 'Name this choice'}</button>
      <button className="cut" title="Remove this line" onClick={() => removeLine(page, index)}><Icon name="close" size={11} /></button>
    </div></EdgeLabelRenderer>
  </>;
}
const nodeTypes = { page: PageCard };
const edgeTypes = { choice: ChoiceLine };

function lines(pages: AdventurePage[], at: Map<string, Point>): ChoiceEdge[] {
  const steps = new Map(pages.map((p) => [p.id, p.steps ?? Infinity]));
  // Labels sit halfway along their line. Where two would touch, the later one moves up or down a row.
  const placed: { x: number; y: number; w: number }[] = [];
  const lane = (from: string, to: string, label: string) => {
    const a = at.get(from)!, b = at.get(to)!;
    const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2, w = label.length * 6.2 + 28;
    const dy = [0, 22, -22, 44, -44].find((d) => placed.every((p) => Math.abs(p.y - y - d) >= 20 || Math.abs(p.x - x) >= (p.w + w) / 2)) ?? 0;
    placed.push({ x, y: y + dy, w });
    return dy;
  };
  const short = (text: string) => text.length > 24 ? `${text.slice(0, 23)}…` : text;
  return pages.flatMap((page) => page.choices.flatMap(({ text, to }, index) => to ? [{
    id: `${page.id}:${index}`, type: 'choice', source: page.id, target: to, label: short(text), data: { dy: lane(page.id, to, short(text)), path: page.path, index },
    className: steps.get(to)! <= steps.get(page.id)! ? 'goes-back' : '',
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  }] : []));
}

export function AdventureMap({ pages, problems, editor }: { pages: AdventurePage[]; problems: Problem[]; editor: React.ReactNode }) {
  const pins = useStore((s) => s.project!.settings.adventureMap);
  const openId = useStore((s) => s.doc?.meta.id);
  const flow = useRef<ReactFlowInstance<PageNode, ChoiceEdge>>(null);
  const canvas = useRef<HTMLDivElement>(null);
  /** Pages made here that the book has not loaded yet. */
  const made = useRef(new Set<string>());
  const at = useMemo(() => placePages(pages, pins), [pages, pins]);
  const edges = useMemo(() => lines(pages, at), [pages, at]);
  const [nodes, setNodes, onNodesChange] = useNodesState<PageNode>([]);
  useEffect(() => setNodes((now) => {
    const shown = new Map(now.map((n) => [n.id, n]));
    return pages.map((page) => {
      const old = shown.get(page.id);
      return {
        ...old, id: page.id, type: 'page', position: old?.dragging ? old.position : at.get(page.id)!,
        data: { page, start: page === pages[0], open: page.id === openId, problems: problems.filter((p) => p.path === page.path).map((p) => p.text) },
      };
    });
  }), [pages, problems, at, openId, setNodes]);

  const { saveSettings } = useStore.getState();
  /** Once one page is placed by hand, all of them stay where they are. */
  const pin = (moved: Record<string, Point>) => saveSettings({ adventureMap: { ...Object.fromEntries(at), ...moved } });

  async function connect(from: AdventurePage, to: string, text = '') {
    let index = 0;
    const known = (id?: string) => !!id && (made.current.has(id) || pages.some((p) => p.id === id));
    const done = await editChoices(from.path, (choices) => {
      // A single choice still waiting for a page is the one this line is for.
      const waiting = choices.flatMap((c, i) => known(c.to) ? [] : [i]);
      if (text || waiting.length !== 1) {
        index = choices.length;
        return [...choices, { text, to }];
      }
      index = waiting[0];
      return choices.map((c, i) => i === index ? { ...c, to } : c);
    });
    return done ? index : undefined;
  }

  async function newPage(position: Point, from?: AdventurePage) {
    const title = (await ask(from ? 'What does the reader choose?' : 'New page', '', { placeholder: from ? 'Open the door' : 'Title', okLabel: 'Create' }))?.trim();
    if (!title || useStore.getState().storyLocked) return;
    const { meta, path } = await api.createDoc('Manuscript', 'scene', title);
    made.current.add(meta.id);
    await pin({ [meta.id]: position });
    if (from) await connect(from, meta.id, title);
    await useStore.getState().flush();
    await useStore.getState().refreshBinder();
    await write(path);
  }

  const onConnectEnd: OnConnectEnd = (event, { fromNode, fromHandle }) => {
    const point = 'changedTouches' in event ? event.changedTouches[0] : event;
    const under = document.elementFromPoint(point.clientX, point.clientY);
    // Anywhere on a page counts, not only its dot. React Flow's own nearest page can be one that is far away.
    const over = under?.closest<HTMLElement>('.react-flow__node')?.dataset.id;
    const page = (id?: string) => pages.find((p) => p.id === id);
    const start = page(fromNode?.id), end = page(over);
    if (!start || start === end) return;
    const forward = fromHandle?.type === 'source';
    if (end) {
      const [a, b] = forward ? [start, end] : [end, start];
      void connect(a, b.id).then((index) => { if (index !== undefined) return nameChoice(a.path, index); }).catch(report);
    } else if (forward && under?.closest('.react-flow__pane')) {
      const { x, y } = flow.current!.screenToFlowPosition({ x: point.clientX, y: point.clientY });
      void newPage({ x: x - 90, y }, start).catch(report);
    }
  };

  async function remove(page: AdventurePage) {
    if (!confirm(`Delete “${page.title}”? Choices that lead here will need a new page.`)) return;
    const store = useStore.getState();
    await store.select(pages.find((p) => p !== page)!.path, 'doc');
    await store.relocate(page.path, async () => { await api.trashNode(page.path); return null; });
  }

  const current = pages.find((p) => p.id === openId);
  return <div className="adventure-map">
    <div className="map-canvas" ref={canvas}>
      {pages.length > 0 && <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} fitView fitViewOptions={{ maxZoom: 1, padding: 0.15 }} minZoom={0.1}
        proOptions={{ hideAttribution: true }} deleteKeyCode={null} connectOnClick={false} connectionRadius={0} nodeDragThreshold={4}
        onInit={(instance) => { flow.current = instance; }}
        onNodesChange={onNodesChange}
        onNodeDragStop={(_e, _node, moved) => void pin(Object.fromEntries(moved.map((n) => [n.id, { x: Math.round(n.position.x), y: Math.round(n.position.y) }])))}
        onNodeClick={(_e, node) => void write(node.data.page.path)}
        onEdgeClick={(_e, edge) => void nameChoice(edge.data!.path, edge.data!.index)}
        onConnectEnd={onConnectEnd}>
        <Background gap={24} size={1} />
        <Controls showInteractive={false} />
        <Panel position="top-left" className="map-tools">
          <button className="btn" onClick={() => {
            const box = canvas.current!.getBoundingClientRect();
            const { x, y } = flow.current!.screenToFlowPosition({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
            const taken = [...at.values()];
            let spot = { x: Math.round(x - 90), y: Math.round(y - 30) };
            while (taken.some((p) => Math.abs(p.x - spot.x) < PAGE_GAP.x && Math.abs(p.y - spot.y) < 80)) spot = { ...spot, x: spot.x + PAGE_GAP.x };
            void newPage(spot).catch(report);
          }}><Icon name="plus" size={15} />New page</button>
          {pins && <button className="btn" onClick={() => void saveSettings({ adventureMap: undefined }).then(() => requestAnimationFrame(() => void flow.current?.fitView({ maxZoom: 1, padding: 0.15 })))}>Tidy up</button>}
        </Panel>
        {problems.length > 0 && <Panel position="top-right"><details className="map-problems" aria-label="To finish">
          <summary>To finish: {problems.length}</summary>
          {problems.map((p, i) => <button key={i} onClick={() => void write(p.path)}><b>{p.title}</b><span>{p.text}</span></button>)}
        </details></Panel>}
        <Panel position="bottom-center" className="map-hint">Drag the dot under a page to another page, or to an empty spot for a new one.</Panel>
      </ReactFlow>}
    </div>
    <div className="map-editor" aria-label="Page">
      {editor}
      {current && pages.length > 1 && <button className="btn ghost map-delete" onClick={() => void remove(current).catch(report)}>Delete this page</button>}
    </div>
  </div>;
}
