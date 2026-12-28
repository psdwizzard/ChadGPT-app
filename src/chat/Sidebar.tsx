import { useEffect, useState } from 'react';
import type { ChatHit, ChatInfo } from '../../core/contract';
import { api, isMac } from '../app/api';
import { Popup } from '../app/NewMenu';
import { ask } from '../app/Prompt';
import { flushEditors, useStore } from '../app/store';
import { Accounts } from './Accounts';
import { GitHubProjects } from './GitHubProjects';
import { Icon } from './Icon';
import { newProject } from './openProject';
import { Projects } from './Projects';
import { report, type Session } from './session';

export function Sidebar({ session, close }: { session: Session; close: () => void }) {
  const chats = session.use((s) => s.chats);
  const current = session.use((s) => s.current);
  const creating = session.use((s) => s.creating);
  const theme = useStore((s) => s.theme);
  const backupFailed = useStore((s) => s.sync.state === 'error');
  const [accounts, setAccounts] = useState(false);
  const [github, setGithub] = useState<'list' | 'link'>();
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<ChatHit[] | null>(null);
  const [menu, setMenu] = useState<{ chat: ChatInfo; x: number; y: number }>();
  const q = query.trim();
  useEffect(() => {
    setHits(null);
    if (!q) return;
    let active = true;
    const timer = setTimeout(() => {
      api.searchChats(q).then((results) => {
        if (active) setHits(results);
      }, (error) => {
        if (active) { setHits([]); report(error); }
      });
    }, 180);
    return () => { active = false; clearTimeout(timer); };
  }, [q]);

  async function change(chat: ChatInfo, rename: boolean) {
    setMenu(undefined);
    const title = rename && (await ask('Name this chat', chat.title, { okLabel: 'Rename' }))?.trim();
    if (rename && !title) return;
    try {
      const updated = await api.updateChat(chat.id, title ? { title } : { archived: !chat.archived });
      session.update(updated);
      if (!title && current?.id === chat.id) {
        setArchived(!!updated.archived);
        setQuery('');
      }
    } catch (error) { report(error); }
  }

  const rows = q ? chats.filter((c) => c.title.toLowerCase().includes(q.toLowerCase())) : [];
  return (
    <aside className="chat-rail" aria-label="Chats">
      <div className="rail-brand drag-bar">
        <img src="/chad/chad-still.webp" alt="" />
        <strong>ChadGPT</strong>
      </div>
      <button className="new-chat" disabled={creating} onClick={() => {
        setArchived(false); setQuery(''); close(); void session.create();
      }}><Icon name="pen" />New chat</button>
      <button className="new-project" onClick={() => { close(); void newProject(session); }}><Icon name="folderNew" />New project</button>
      <button className="rail-link" onClick={() => setGithub('list')}><Icon name="cloud" />Open from GitHub</button>
      <button className="rail-link" onClick={() => setGithub('link')}><Icon name="link" />Add a Git link</button>
      {github && <GitHubProjects link={github === 'link'} session={session} close={() => { setGithub(undefined); close(); }} />}
      <label className="chat-search">
        <Icon name="search" />
        <input id="chat-search" type="search" placeholder="Search chats" aria-label="Search chats" value={query} onChange={(e) => setQuery(e.target.value)} />
        {!query && <kbd>{isMac() ? '⌘' : 'Ctrl '}K</kbd>}
      </label>
      <h2>{q ? 'Results in this project' : archived ? 'Archived chats' : 'Projects'}</h2>
      <div className="rail-scroll">
        {!q && <Projects session={session} archived={archived} close={close} onChatMenu={(chat, r) => setMenu({ chat, x: r.left, y: r.bottom })} />}
        {rows.map((c) => (
          <button className="chat-hit" key={c.id} onClick={() => { session.open(c.id); close(); }}><b>{c.title}</b></button>
        ))}
        {q && hits?.map((h) => (
          <button className="chat-hit" key={`${h.chatId}:${h.messageId}`} onClick={() => { session.open(h.chatId, h.messageId); close(); }}>
            <b>{h.chatTitle}</b><span>{h.snippet}</span>
          </button>
        ))}
        {q && !hits && <p>Searching…</p>}
        {q && !rows.length && hits?.length === 0 && <p>No matches.</p>}
      </div>
      {menu && <Popup x={menu.x} y={menu.y} onClose={() => setMenu(undefined)}>
        <button onClick={() => void change(menu.chat, true)}>Rename</button>
        <button onClick={() => void change(menu.chat, false)}>{menu.chat.archived ? 'Restore' : 'Archive'}</button>
      </Popup>}
      <button className="rail-link" onClick={() => { setQuery(''); setArchived(!archived); }}><Icon name={archived ? 'left' : 'archive'} />{archived ? 'Back to projects' : 'Archived chats'}</button>
      <button className={`rail-link${backupFailed ? ' needs-help' : ''}`} onClick={() => setAccounts(true)}><Icon name="person" />{backupFailed ? 'Backup needs help' : 'Accounts and backup'}</button>
      {accounts && <Accounts close={() => setAccounts(false)} />}
      <div className="rail-foot">
        <button className="rail-link" onClick={() => void flushEditors().then(() => useStore.getState().set({ studio: true }), report)}><Icon name="studio" />Studio</button>
        <button className="icon-btn" title={theme === 'dark' ? 'Light theme' : 'Dark theme'} onClick={() => useStore.getState().setTheme(theme === 'dark' ? 'light' : 'dark')}><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
      </div>
    </aside>
  );
}
