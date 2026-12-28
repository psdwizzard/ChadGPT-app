import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, isMac } from '../app/api';
import type { ProjectSummary } from '../../core/story/projects';
import { useStore } from '../app/store';
import { useProjectDocs } from '../app/useProjectDocs';
import { ChadAvatar } from '../chad/ChadAvatar';
import { getState as playerState, stop } from '../voice/player';
import { Book } from './Book';
import { Conversation } from './Conversation';
import { Composer } from './Composer';
import { Filing } from './Filing';
import { GitHubProjects } from './GitHubProjects';
import { Icon } from './Icon';
import { Playback, read, ReadingBar } from './Playback';
import { Sidebar } from './Sidebar';
import { Spend } from './Cards';
import { newProject, openProject } from './openProject';
import { dispatch, report, sessionFor, useWork, type Session } from './session';

/** Shown when no project is open: the same folders and the same button as the sidebar. */
export function Library() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [github, setGithub] = useState<'list' | 'link'>();
  useEffect(() => { void api.projects().then(setProjects, report); }, []);
  return <main className="chat-library">
    <section>
      <ChadAvatar mood="idle" size={94} />
      <h1>Your projects</h1>
      <button className="btn primary" onClick={() => void newProject()}>New project</button>
      <button className="btn" onClick={() => setGithub('list')}>Open from GitHub</button>
      <button className="btn" onClick={() => setGithub('link')}>Add a Git link</button>
      {github && <GitHubProjects link={github === 'link'} close={() => setGithub(undefined)} />}
      <button className="btn" onClick={() => void api.openProjectDialog().then((info) => { if (info) return useStore.getState().setProject(info); }).catch(report)}>Open folder</button>
      {projects.map((p) => <button className="recent-item" title={p.root} key={p.root} onClick={() => void openProject(p.root)}><Icon name="folder" />{p.name}</button>)}
      <button className="btn ghost" onClick={() => useStore.getState().set({ studio: true })}>Studio</button>
    </section>
  </main>;
}

/** Chad's work in every book, not only the open one. */
export function Work() {
  const requests = useWork((s) => s.requests);
  useEffect(() => window.gitscribe!.onChadEvent(dispatch), []);
  return requests.length > 0 ? <Spend request={requests[0]} key={requests[0].id} /> : null;
}

export function ChatWorkspace({ children }: { children: ReactNode }) {
  useProjectDocs(true);
  const [session] = useState(() => sessionFor(useStore.getState().project!));
  useEffect(() => {
    let active = true;
    const unsubscribe = window.gitscribe!.onChadEvent((event) => {
      if (event.type !== 'chat-done' || !event.message.text || event.message.status !== 'done') return;
      if (event.chatId !== session.use.getState().current?.id) return;
      void api.getPrefs().then((prefs) => {
        if (active && prefs.autoRead && session.use.getState().current?.id === event.chatId) read(event.message.text, event.message.id);
      }, report);
    });
    void session.start();
    return () => { active = false; unsubscribe(); stop(); };
  }, [session]);
  return children || <Desk session={session} />;
}

function Desk({ session }: { session: Session }) {
  const thread = session.use((s) => s.current);
  const chat = session.use((s) => s.chats.find((c) => c.id === s.current?.id));
  const failed = session.use((s) => s.failed);
  const showBook = session.use((s) => s.showBook);
  const [rail, setRail] = useState(() => window.innerWidth >= 1050);
  const [ratio, setRatio] = useState(50);
  const panes = useRef<HTMLDivElement>(null);
  const clamp = (value: number) => setRatio(Math.min(66, Math.max(34, value)));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setRail(true);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('#chat-search')?.select());
      } else if (e.key === 'Escape' && !document.querySelector('.modal') && playerState().id) stop();
      else if (e.key === 'Escape' && window.innerWidth < 1050) setRail(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return <main className={`chat-desk ${isMac() ? 'mac' : ''} ${rail ? 'has-rail' : ''} ${showBook ? 'show-book' : ''}`}>
    {rail && <>
      <button className="rail-shade" aria-label="Close chats" onClick={() => setRail(false)} />
      <Sidebar session={session} close={() => { if (window.innerWidth < 1050) setRail(false); }} />
    </>}
    <div ref={panes} className="chat-panes" style={{ '--conversation-width': `${ratio}%` } as CSSProperties}>
      <section className="conversation" aria-label="Conversation">
        <header className="chat-header drag-bar">
          <button className="icon-btn" title={rail ? 'Hide chats' : 'Show chats'} onClick={() => setRail(!rail)}><Icon name="panel" size={19} /></button>
          <strong>{chat?.title || 'Chat with Chad'}</strong>
          <Playback />
          <button className="icon-btn narrow-only" title="Open book" onClick={() => session.use.setState({ showBook: true })}><Icon name="book" /></button>
        </header>
        {thread && chat ? <>
          <Conversation key={thread.id} thread={thread} session={session} />
          <ReadingBar book={false} />
          <Filing session={session} />
          <Composer key={`draft:${thread.id}`} chat={chat} thread={thread} session={session} />
        </> : <div className="empty">{failed ? <button className="btn" onClick={() => void session.start()}>Try opening chats again</button> : 'Opening chats…'}</div>}
      </section>
      <div role="separator" aria-label="Resize conversation" aria-orientation="vertical" aria-valuemin={34} aria-valuemax={66} aria-valuenow={Math.round(ratio)} tabIndex={0} className="chat-divider"
        onDoubleClick={() => setRatio(50)}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const rect = panes.current!.getBoundingClientRect();
          clamp(100 * (e.clientX - rect.left) / rect.width);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') clamp(ratio - 3);
          if (e.key === 'ArrowRight') clamp(ratio + 3);
        }} />
      <Book session={session} />
    </div>
  </main>;
}
