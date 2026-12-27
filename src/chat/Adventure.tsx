// The adventure side of the book pane: choices under a page, the map, playing it, and sharing it.
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { adventureMap, pageChoices, playAnchor, type Choice } from '../../core/adventure';
import type { CompileFormat } from '../../core/compile';
import type { Doc } from '../../core/types';
import { api } from '../app/api';
import { flushEditors, useStore } from '../app/store';
import { useProjectDocs } from '../app/useProjectDocs';
import { AdventureMap } from './AdventureMap';
import { bookPages } from './Book';
import { Icon } from './Icon';
import { report } from './session';

/** The whole book in order, with the open page as it is on screen rather than as last saved. */
function useBook() {
  const { docs } = useProjectDocs();
  const binder = useStore((s) => s.binder);
  const doc = useStore((s) => s.doc);
  return useMemo(() => {
    const byPath = new Map(docs?.map((d) => [d.path, d]));
    if (doc) byPath.set(doc.path, doc);
    return bookPages(binder).Book.flatMap((p) => byPath.get(p.path) ?? []);
  }, [docs, binder, doc]);
}

export function useAdventure() {
  const setting = useStore((s) => s.project!.settings.adventure);
  const binder = useStore((s) => s.binder);
  // The same rule as isAdventure, without reading a whole novel to find out it is not one.
  return useMemo(() => setting ?? bookPages(binder).Book.some((p) => p.branches), [setting, binder]);
}

const open = (path: string) => void useStore.getState().select(path, 'doc');

export function Choices({ doc, locked }: { doc: Doc; locked: boolean }) {
  const book = useBook();
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const choices = pageChoices(doc.meta);
  const ending = doc.meta.ending === true;
  const { pages } = useMemo(() => adventureMap(book), [book]);
  const from = pages.filter((p) => p.id !== doc.meta.id && p.choices.some((c) => c.to === doc.meta.id));
  const { setMeta } = useStore.getState();
  const change = (i: number, patch: Partial<Choice>) => setMeta({ choices: choices.map((c, n) => n === i ? { ...c, ...patch } : c) });

  async function newPage(i: number) {
    setBusy(true);
    try {
      const made = await api.createDoc('Manuscript', 'scene', choices[i].text.trim() || 'New page');
      // The writer may have typed on while the page was being made.
      const now = useStore.getState().doc;
      if (now?.meta.id !== doc.meta.id) return;
      setMeta({ choices: pageChoices(now.meta).map((c, n) => n === i ? { ...c, to: made.meta.id } : c) });
      await useStore.getState().flush();
      await useStore.getState().refreshBinder();
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }

  return <section className="choices" aria-label="Choices">
    <h3>{ending ? 'The End' : 'What can the reader do?'}</h3>
    {!ending && <div ref={list}>
      {choices.map((choice, i) => {
        const target = pages.find((p) => p.id === choice.to);
        return <div className="choice" key={i}>
          <input className="field" aria-label={`Choice ${i + 1}`} placeholder="Open the door" value={choice.text} disabled={locked} onChange={(e) => change(i, { text: e.target.value })} />
          <select className={`field${target ? '' : ' needs-page'}`} aria-label={`Where choice ${i + 1} leads`} disabled={locked || busy} value={target?.id ?? ''} onChange={(e) => {
            if (e.target.value === 'new') void newPage(i); else change(i, { to: e.target.value || undefined });
          }}>
            <option value="">Goes to…</option>
            <option value="new">＋ New page</option>
            {pages.filter((p) => p.id !== doc.meta.id).map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
          <button className="icon-btn" title={target ? `Open ${target.title}` : 'Choose a page first'} disabled={!target} onClick={() => open(target!.path)}><Icon name="right" /></button>
          <button className="icon-btn" title="Remove this choice" disabled={locked} onClick={() => setMeta({ choices: choices.filter((_, n) => n !== i) })}><Icon name="close" size={15} /></button>
        </div>;
      })}
    </div>}
    <div className="choice-foot">
      {!ending && <button className="btn" disabled={locked} onClick={() => {
        // At once, or the first keys typed would press this button again.
        flushSync(() => setMeta({ choices: [...choices, { text: '' }] }));
        list.current?.querySelector<HTMLInputElement>('.choice:last-child input')?.focus();
      }}><Icon name="plus" size={15} />Add a choice</button>}
      {(ending || !choices.length) && <label className="check"><input type="checkbox" checked={ending} disabled={locked} onChange={(e) => setMeta({ ending: e.target.checked || undefined })} />The story ends here</label>}
    </div>
    {from.length > 0 && <p>Readers come here from {from.map((p, i) => <span key={p.id}>{i > 0 && ', '}<button onClick={() => open(p.path)}>{p.title}</button></span>)}</p>}
  </section>;
}

export type AdventureView = 'map' | 'play' | 'share' | undefined;

/** `editor` is the open page. The map shows it alongside, so Book leaves it out while the map is open. */
export function AdventureBar({ view, setView, editor }: { view: AdventureView; setView: (view: AdventureView) => void; editor: React.ReactNode }) {
  const book = useBook();
  const { pages, problems, endings } = useMemo(() => adventureMap(book), [book]);
  const close = () => setView(undefined);
  return <div className="adventure-bar">
    <button className="btn" onClick={() => setView('map')}><Icon name="map" size={16} />Map{problems.length > 0 && <b title={`${problems.length} to finish`}>{problems.length}</b>}</button>
    <button className="btn" disabled={!pages.length} onClick={() => setView('play')}><Icon name="play" size={15} />Play</button>
    <button className="btn" onClick={() => setView('share')}><Icon name="share" size={16} />Share</button>
    {view === 'map' && <Overlay title="Map" note={`${pages.length} ${pages.length === 1 ? 'page' : 'pages'}, ${endings} ${endings === 1 ? 'ending' : 'endings'}`} close={close}>
      <AdventureMap pages={pages} problems={problems} editor={editor} />
    </Overlay>}
    {view === 'play' && <Play close={close} pages={pages} />}
    {view === 'share' && <Share close={close} unfinished={problems.length} />}
  </div>;
}

function Overlay({ title, note, close, children, actions }: { title: string; note?: string; close: () => void; children: React.ReactNode; actions?: React.ReactNode }) {
  useEffect(() => {
    // Escape in a question on top of this one only closes the question.
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !(e.target as Element).closest?.('form.modal')) close(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  return <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
    <div className={`modal adventure-view ${title.toLowerCase()}`} role="dialog" aria-label={title}>
      <header><strong>{title}</strong>{note && <span>{note}</span>}<div className="spacer" />{actions}<button autoFocus className="icon-btn" title="Close" onClick={close}><Icon name="close" /></button></header>
      {children}
    </div>
  </div>;
}

function Play({ pages, close }: { pages: ReturnType<typeof adventureMap>['pages']; close: () => void }) {
  const [src, setSrc] = useState('');
  const [trail, setTrail] = useState([pages[0].id]);
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    let url = '', active = true;
    void flushEditors().then(() => api.playAdventure()).then((html) => {
      if (!active) return;
      url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      setSrc(url);
    }).catch((error) => { report(error); if (active) close(); });
    return () => { active = false; URL.revokeObjectURL(url); };
  }, []);
  const here = pages.find((p) => p.id === trail.at(-1));
  const go = (next: string[]) => {
    setTrail(next);
    frame.current!.contentWindow!.location.hash = playAnchor(next.at(-1)!);
  };
  return <Overlay title="Play" note={here?.title} close={close} actions={<>
    <button className="btn ghost" disabled={trail.length < 2} onClick={() => go(trail.slice(0, -1))}><Icon name="left" size={15} />Back</button>
    <button className="btn ghost" disabled={trail.length < 2} onClick={() => go(trail.slice(0, 1))}>Start over</button>
    {here && <button className="btn ghost" onClick={() => { close(); open(here.path); }}><Icon name="pen" size={15} />Edit this page</button>}
  </>}>
    {/* No scripts can run in here. The reader moves with plain links, which only change the address after the #. */}
    {src ? <iframe ref={frame} title="Your adventure" src={src} sandbox="allow-same-origin" onLoad={(e) => {
      const page = e.currentTarget.contentWindow!;
      page.addEventListener('hashchange', () => {
        const id = pages.find((p) => `#${playAnchor(p.id)}` === page.location.hash)?.id;
        // Back and Start over have already updated the trail.
        if (id) setTrail((now) => now.at(-1) === id ? now : [...now, id]);
      });
    }} /> : <div className="empty">Opening…</div>}
  </Overlay>;
}

const formats: { format: CompileFormat; name: string; detail: string }[] = [
  { format: 'adventure', name: 'Playable web page', detail: 'One file. Readers open it in any browser and click their choices.' },
  { format: 'pdf', name: 'PDF to print', detail: 'Numbered pages that say “turn to 12”, mixed up so nobody reads ahead.' },
  { format: 'docx', name: 'Word document', detail: 'The same numbered book, to edit or send to a printer.' },
];

function Share({ close, unfinished }: { close: () => void; unfinished: number }) {
  const [busy, setBusy] = useState<CompileFormat>();
  async function make(format: CompileFormat) {
    setBusy(format);
    try {
      await flushEditors();
      const made = await api.compile({ format, folders: ['Manuscript'], titlePage: true, synopsis: false, pageBreaks: true });
      if (made) { await api.showFile(made.path); close(); }
    } catch (error) { report(error); }
    finally { setBusy(undefined); }
  }
  return <Overlay title="Share" close={close}>
    <div className="body share-list">
      {unfinished > 0 && <p>{unfinished === 1 ? 'One thing is' : `${unfinished} things are`} still unfinished. The Map shows what.</p>}
      {formats.map(({ format, name, detail }) => <button key={format} disabled={!!busy} onClick={() => void make(format)}><b>{busy === format ? 'Making it…' : name}</b><span>{detail}</span></button>)}
      <p>Page titles are only for you. Readers don’t see them.</p>
    </div>
  </Overlay>;
}
