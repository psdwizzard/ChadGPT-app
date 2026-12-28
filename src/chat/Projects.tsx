import { useEffect, useState } from 'react';
import type { ChatInfo } from '../../core/contract';
import type { ProjectSummary } from '../../core/story/projects';
import { api } from '../app/api';
import { Popup } from '../app/NewMenu';
import { ask } from '../app/Prompt';
import { useStore } from '../app/store';
import { Icon } from './Icon';
import { useAdventure } from './Adventure';
import { connectBackup, openProject } from './openProject';
import { report, useWork, type Session } from './session';

const SHOWN = 6;

function Mark({ working, fresh }: { working: boolean; fresh: boolean }) {
  if (working) return <i className="mark working" role="img" aria-label="Chad is working" title="Chad is working" />;
  return fresh ? <i className="mark" role="img" aria-label="New reply" title="New reply" /> : null;
}

/** Projects as folders with their chats inside. Opening a chat in another folder switches to that project. */
export function Projects({ session, archived, close, onChatMenu }: {
  session: Session; archived: boolean; close: () => void; onChatMenu: (chat: ChatInfo, at: DOMRect) => void;
}) {
  const project = useStore((s) => s.project)!;
  const chats = session.use((s) => s.chats);
  const current = session.use((s) => s.current);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [open, setOpen] = useState<Record<string, boolean>>({ [project.root]: true });
  const [all, setAll] = useState<Record<string, boolean>>({});
  const [menu, setMenu] = useState<{ item: ProjectSummary; x: number; y: number }>();
  const { name } = project.settings;
  const adventure = useAdventure();
  const { working, fresh } = useWork();
  useEffect(() => {
    let active = true;
    void api.projects().then((list) => { if (active) setProjects(list); }, report);
    return () => { active = false; };
  }, [project.root, name]);

  async function rename() {
    setMenu(undefined);
    const next = (await ask('Name this project', name, { okLabel: 'Rename' }))?.trim();
    if (next) await useStore.getState().saveSettings({ name: next });
  }

  const known = projects.some((p) => p.root === project.root);
  const folders = known ? projects : [{ root: project.root, name, updatedAt: 0, chats: [] }, ...projects];
  return <>
    {folders.map((item) => {
      const here = item.root === project.root;
      const rows = here ? chats.filter((c) => !!c.archived === archived) : item.chats;
      const expanded = !!open[item.root];
      const visible = all[item.root] ? rows : rows.slice(0, SHOWN);
      const title = here ? name : item.name;
      return <section key={item.root} className={`project${here ? ' here' : ''}`} aria-label={title}>
        <div className="chat-row project-row">
          <button aria-expanded={expanded} title={title} onClick={() => setOpen({ ...open, [item.root]: !expanded })}>
            <Icon name={expanded ? 'folderOpen' : 'folder'} /><span>{title}</span>
          </button>
          {(!here || !expanded) && <Mark working={Object.values(working).includes(item.root)} fresh={Object.values(fresh).includes(item.root)} />}
          <button className="icon-btn" title={`New chat in ${title}`} onClick={() => {
            close();
            if (here) void session.create(); else void openProject(item.root, 'new');
          }}><Icon name="pen" size={15} /></button>
          <button className="icon-btn" aria-label={`Options for ${title}`} onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ item, x: r.left, y: r.bottom });
          }}><Icon name="more" /></button>
        </div>
        {expanded && <div className="project-chats">
          {visible.map((c) => {
            const selected = here && c.id === current?.id;
            const info = here ? chats.find((chat) => chat.id === c.id) : undefined;
            return <div className={`chat-row${selected ? ' selected' : ''}`} key={c.id}>
              <button aria-current={selected} title={c.title} onClick={() => {
                close();
                if (here) session.open(c.id); else void openProject(item.root, c.id);
              }}>{c.title}</button>
              <Mark working={c.id in working} fresh={c.id in fresh} />
              {info && <button className="icon-btn" aria-label={`Options for ${c.title}`} onClick={(e) => onChatMenu(info, e.currentTarget.getBoundingClientRect())}><Icon name="more" /></button>}
            </div>;
          })}
          {rows.length > SHOWN && !all[item.root] && <button className="more-chats" onClick={() => setAll({ ...all, [item.root]: true })}>Show {rows.length - SHOWN} more</button>}
          {!rows.length && <p>{archived && here ? 'No archived chats.' : 'No chats yet.'}</p>}
        </div>}
      </section>;
    })}
    {menu && <Popup x={menu.x} y={menu.y} onClose={() => setMenu(undefined)}>
      {menu.item.root === project.root ? <>
        <button onClick={() => void rename()}>Rename</button>
        <button onClick={() => { setMenu(undefined); void useStore.getState().saveSettings({ adventure: !adventure }); }}>{adventure ? 'Make it a regular book' : 'Make it an adventure book'}</button>
        {!project.remote && <button onClick={() => {
          setMenu(undefined);
          void api.githubStatus().then(async ({ signedIn }) => {
            if (!signedIn) throw new Error('Sign in to GitHub under Accounts and backup first.');
            await connectBackup(name);
            useStore.getState().toast('This project now has a private backup on GitHub.', 'success');
          }).catch(report);
        }}>Back up to GitHub</button>}
      </> : <button onClick={() => { setMenu(undefined); void openProject(menu.item.root); }}>Open</button>}
      <button onClick={() => { setMenu(undefined); void api.showFile(menu.item.root).catch(report); }}>Show in folder</button>
    </Popup>}
  </>;
}
