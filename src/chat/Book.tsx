import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { EditorContent, type Editor } from '@tiptap/react';
import type { BinderNode, Doc } from '../../core/types';
import type { PassageRef } from '../../core/contract';
import { countWords } from '../../core/doc';
import { docType } from '../../core/doctypes';
import { api } from '../app/api';
import { DropZone, TitleInput } from '../app/Editor';
import { ask } from '../app/Prompt';
import { useStore } from '../app/store';
import { useMarkdownEditor } from '../app/useMarkdownEditor';
import { Icon } from './Icon';
import { report, type Session, type Thread } from './session';
import { ReadingBar, ReadPassage } from './Playback';
import { AdventureBar, Choices, useAdventure, type AdventureView } from './Adventure';
import { isFrontMatter } from '../../core/adventure';
import { Found, type Jump, showMatch } from './BookSearch';
import { Picture } from './Picture';
import { Connections } from './Connections';

const sections = {
  Book: { label: 'chapter', type: 'text' }, People: { label: 'person', type: 'character' },
  Places: { label: 'place', type: 'location' }, Notes: { label: 'note', type: 'note' },
};
type Section = keyof typeof sections;

function section(node: BinderNode): Section {
  if (node.type === 'character' || /^(People|Characters)\//i.test(node.path)) return 'People';
  if (node.type === 'location' || /^(Places|World\/Locations)\//i.test(node.path)) return 'Places';
  if (/^Manuscript\//i.test(node.path) || ['scene', 'chapter'].includes(node.type)) return 'Book';
  return 'Notes';
}

export function bookPages(binder: BinderNode | null) {
  const pages: Record<Section, BinderNode[]> = { Book: [], People: [], Places: [], Notes: [] };
  function visit(node: BinderNode) {
    if (node.kind === 'doc') {
      if (!['dialogue', 'strings'].includes(node.type)) pages[section(node)].push(node);
    } else node.children?.forEach(visit);
  }
  if (binder) visit(binder);
  return pages;
}

export function Book({ session }: { session: Session }) {
  const binder = useStore((s) => s.binder);
  const path = useStore((s) => s.doc?.path);
  const locked = useStore((s) => s.storyLocked);
  const thread = session.use((s) => s.current);
  const pages = useMemo(() => bookPages(binder), [binder]);
  const tabs = Object.keys(sections) as Section[];
  const [empty, setEmpty] = useState<Section>();
  const [remember, setRemember] = useState<Partial<Record<Section, string>>>({});
  const selected = tabs.find((t) => pages[t].some((p) => p.path === path));
  const tab = empty ?? selected ?? 'Book';
  const list = pages[tab];
  const index = list.findIndex((p) => p.path === path);
  const adventure = useAdventure() && tab === 'Book';
  const [view, setView] = useState<AdventureView>();
  const [query, setQuery] = useState<string>();
  /** The results are in place of the page. Opening one brings the page back and keeps the search. */
  const [listing, setListing] = useState(false);
  const [jump, setJump] = useState<Jump>();
  const searching = query !== undefined && listing && !!query.trim();
  const { type } = sections[tab];
  const label = adventure ? 'page' : sections[tab].label;
  const select = useStore((s) => s.select);
  useEffect(() => { setEmpty(undefined); }, [path]);
  useEffect(() => {
    if (index < 0 && list.length) void select(list[0].path, 'doc');
  }, [index, list, select]);

  function closeSearch() {
    setQuery(undefined);
    setJump(undefined);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f' || document.querySelector('.modal')) return;
      e.preventDefault();
      // At once, or the first letters typed would be selected and lost.
      flushSync(() => {
        session.use.setState({ showBook: true });
        setQuery((q) => q ?? '');
        setListing(true);
      });
      document.querySelector<HTMLInputElement>('#book-search')!.select();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [session]);

  function caption() {
    if (tab !== 'Book') return tab;
    if (isFrontMatter(list[index].title)) return '';
    const number = list.slice(0, index + 1).filter((p) => !isFrontMatter(p.title)).length;
    return adventure ? (number === 1 ? 'The first page' : 'Page') : `Chapter ${number}`;
  }

  async function add() {
    const title = (await ask(`New ${label}`, '', { placeholder: 'Title', okLabel: 'Create' }))?.trim();
    if (!title || useStore.getState().storyLocked) return;
    try {
      const doc = await api.createDoc(docType(type).folder, type, title);
      await useStore.getState().refreshBinder();
      await select(doc.path, 'doc');
    } catch (error) { report(error); }
  }

  const page = index >= 0 && <BookPage key={path} adventure={adventure} caption={caption()} thread={thread} session={session} jump={jump?.path === path ? jump : undefined} onAsk={() => setView(undefined)} />;
  return (
    <section className="book-pane" aria-label="Story" inert={locked}>
      <nav className="book-tabs drag-bar" aria-label="Story sections">
        {tabs.map((t) => <button key={t} aria-pressed={tab === t} onClick={() => {
          setListing(false);
          if (selected) setRemember({ ...remember, [selected]: path });
          const next = pages[t].find((p) => p.path === remember[t]) ?? pages[t][0];
          setEmpty(next ? undefined : t);
          if (next) void select(next.path, 'doc');
        }}>{t}</button>)}
        <button className="icon-btn" title={`New ${label}`} onClick={add}><Icon name="plus" /></button>
        <button className="icon-btn" title="Search your story" aria-pressed={query !== undefined} onClick={() => {
          if (query !== undefined) return closeSearch();
          setQuery('');
          setListing(true);
        }}><Icon name="search" /></button>
        <button className="icon-btn narrow-only" title="Back to chat" onClick={() => session.use.setState({ showBook: false })}><Icon name="close" /></button>
      </nav>
      {query !== undefined && <div className="book-search">
        <Icon name="search" />
        <input autoFocus id="book-search" type="search" placeholder="Find a name, a place or any words" aria-label="Search your story" value={query}
          onFocus={() => setListing(true)} onChange={(e) => { setQuery(e.target.value); setListing(true); }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') closeSearch();
            else if (e.key === 'Enter') document.querySelector<HTMLButtonElement>('.found button')?.click();
          }} />
        {!listing && query.trim() && <button className="btn ghost" onClick={() => setListing(true)}>Results</button>}
        <button className="icon-btn" title="Close search" onClick={closeSearch}><Icon name="close" /></button>
      </div>}
      {adventure && !searching && <AdventureBar view={view} setView={setView} editor={page} />}
      {searching ? <Found query={query} pages={pages} open={(next) => {
        void select(next.path, 'doc').then(() => { setListing(false); setJump(next); });
      }} /> : index >= 0 ? <>
        <div className="page-nav">
          <button className="icon-btn" title={`Previous ${label}`} disabled={!index} onClick={() => void select(list[index - 1].path, 'doc')}><Icon name="left" /></button>
          <label>{list[index].title}<Icon name="down" size={14} />
            <select aria-label={`Choose ${label}`} value={path} onChange={(e) => void select(e.target.value, 'doc')}>
              {list.map((p, i) => <option value={p.path} key={p.path}>{tab === 'Book' && `${i + 1}. `}{p.title}</option>)}
            </select>
          </label>
          <button className="icon-btn" title={`Next ${label}`} disabled={index === list.length - 1} onClick={() => void select(list[index + 1].path, 'doc')}><Icon name="right" /></button>
        </div>
        {!(adventure && view === 'map') && page}
      </> : <div className="blank-book">
        <Icon name="book" size={32} />
        <button className="btn" onClick={add}>New {label}</button>
      </div>}
    </section>
  );
}

function BookPage({ caption, adventure, thread, session, jump, onAsk }: { caption: string; adventure: boolean; thread?: Thread; session: Session; jump?: Jump; onAsk: () => void }) {
  const doc = useStore((s) => s.doc)!;
  const version = useStore((s) => s.docVersion);
  const locked = doc.meta.status === 'Locked';
  const storyLocked = useStore((s) => s.storyLocked);
  const dirty = useStore((s) => s.dirty);
  const saving = useStore((s) => s.saving);
  const words = useMemo(() => countWords(doc.body), [doc.body]);
  const editor = useMarkdownEditor({ docPath: doc.path, body: doc.body, version, onChange: useStore.getState().setBody });
  useLayoutEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(!locked && !storyLocked, false);
  }, [editor, locked, storyLocked]);
  useEffect(() => {
    if (editor && jump) return showMatch(editor, jump);
  }, [editor, jump]);
  return <>
    <DropZone editor={editor} docPath={doc.path}>
      <div className={`page${adventure ? ' adventure' : ''}`}>
        <div className="page-label">{caption}</div>
        <TitleInput />
        <div className="page-rule" />
        <Picture doc={doc} locked={locked || storyLocked} />
        {doc.meta.type === 'character' && <Connections doc={doc} locked={locked || storyLocked} />}
        <EditorContent editor={editor} />
        {adventure && !isFrontMatter(doc.meta.title) && <Choices doc={doc} locked={locked || storyLocked} />}
        {editor && !storyLocked && <Selection editor={editor} doc={doc} thread={thread} session={session} onAsk={onAsk} />}
      </div>
    </DropZone>
    <ReadingBar book />
    <footer><span>{words.toLocaleString()} {words === 1 ? 'word' : 'words'}</span><span>{locked ? 'Locked in Studio' : storyLocked ? 'Updating…' : saving ? 'Saving…' : dirty ? 'Not saved yet' : 'Saved'}</span></footer>
  </>;
}

export function passage(editor: Editor, doc: Doc): PassageRef {
  const { from, to } = editor.state.selection;
  const body = editor.state.doc;
  return {
    path: doc.path, docId: doc.meta.id, title: doc.meta.title,
    text: body.textBetween(from, to, '\n', '\n'),
    before: body.textBetween(Math.max(0, from - 400), from, '\n', '\n').slice(-400),
    after: body.textBetween(to, Math.min(body.content.size, to + 400), '\n', '\n').slice(0, 400),
  };
}

function Selection({ editor, doc, thread, session, onAsk }: { editor: Editor; doc: Doc; thread?: Thread; session: Session; onAsk: () => void }) {
  const [position, setPosition] = useState<{ left: number; top: number }>();
  useEffect(() => {
    const scroller = editor.view.dom.closest('.editor-scroll')!;
    const update = () => {
      if (editor.isDestroyed || editor.state.selection.empty || !editor.isFocused) return setPosition(undefined);
      const bounds = scroller.getBoundingClientRect();
      const { from, to } = editor.state.selection;
      const start = editor.view.coordsAtPos(from);
      const end = editor.view.coordsAtPos(to);
      if (end.bottom < bounds.top || start.top > bounds.bottom) return setPosition(undefined);
      const left = Math.max(bounds.left + 110, Math.min(bounds.right - 110, (start.left + end.left) / 2));
      const top = start.top > bounds.top + 50 ? start.top - 46 : Math.min(end.bottom + 6, bounds.bottom - 46);
      setPosition({ left, top });
    };
    editor.on('selectionUpdate', update).on('blur', update).on('focus', update);
    scroller.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      editor.off('selectionUpdate', update).off('blur', update).off('focus', update);
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [editor]);
  if (!position) return null;
  return <div className="passage-bubble" style={position} onMouseDown={(e) => e.preventDefault()}>
    <button disabled={!thread || thread.use.getState().sending} onClick={() => {
      thread?.edit({ passage: passage(editor, doc) });
      onAsk();
      session.use.setState({ showBook: false });
      requestAnimationFrame(() => document.getElementById('chat-draft')?.focus());
    }}>Ask Chad</button>
    <ReadPassage id={`book:${doc.meta.id}`} text={() => passage(editor, doc).text} />
  </div>;
}
