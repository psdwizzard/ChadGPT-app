// Pick a repository on GitHub to write in. Stories come first, then empty ones to start in. Anything
// else only shows up in a search, with the reason it can't be opened. With `link`, paste an address instead.
import { useEffect, useState } from 'react';
import type { DeviceCode, GitHubStatus, GitHubStory } from '../../core/contract';
import { api } from '../app/api';
import { GitHubSignIn } from './Accounts';
import { Icon } from './Icon';
import { openFromGitHub } from './openProject';
import type { Session } from './session';

const kinds = { story: '', empty: 'Empty, ready to start', other: 'Not set up for writing' };

export function GitHubProjects({ link, session, close }: { link: boolean; session?: Session; close: () => void }) {
  const [github, setGithub] = useState<GitHubStatus>();
  const [code, setCode] = useState<DeviceCode>();
  const [stories, setStories] = useState<GitHubStory[]>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  async function act(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  }
  const load = () => act('list', async () => setStories(await api.githubStories()));
  useEffect(() => { void act('check', async () => setGithub(await api.githubStatus())); }, []);
  useEffect(() => { if (github?.signedIn && !link) void load(); }, [github?.signedIn, link]);

  const q = query.trim().toLowerCase();
  const shown = (['story', 'empty', ...(q ? ['other'] as const : [])] as const)
    .flatMap((kind) => stories?.filter((s) => s.kind === kind && s.repo.toLowerCase().includes(q)) ?? []);
  const opening = busy === 'link' || stories?.some((s) => s.repo === busy);
  const title = link ? 'Add a Git link' : 'Open from GitHub';
  const leave = () => { if (!opening) close(); };

  return <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) leave(); }} onKeyDown={(e) => { if (e.key === 'Escape') leave(); }}>
    <div role="dialog" aria-label={title} className="modal accounts-dialog github-dialog">
      <div className="body">
        <div className="voice-title"><strong>{title}</strong><button autoFocus className="icon-btn" title="Close" disabled={opening} onClick={close}><Icon name="close" /></button></div>
        {github && !github.signedIn && <>
          <p>{code ? <>Enter <b className="account-code">{code.userCode}</b> on GitHub, then come back here.</> : link ? 'Sign in, then paste your link.' : 'Sign in to see your projects.'}</p>
          <div className="account-actions"><GitHubSignIn {...{ github, code, setCode, setGithub, busy, act }} /></div>
        </>}
        {link && github?.signedIn && <form onSubmit={(e) => {
          e.preventDefault();
          void act('link', async () => { if (await openFromGitHub(await api.githubStory(query), session)) close(); });
        }}>
          <input autoFocus className="field" placeholder="https://github.com/name/story" aria-label="Git link" value={query} disabled={opening} onChange={(e) => setQuery(e.target.value)} />
          <button className="btn primary" disabled={opening || !query.trim()}>{opening ? 'Opening…' : 'Add'}</button>
        </form>}
        {stories && <>
          <input className="field" type="search" placeholder="Search your GitHub" aria-label="Search your GitHub" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="github-list">
            {shown.map((story) => {
              const [owner, name] = story.repo.split('/');
              return <button key={story.repo} disabled={!!busy || story.kind === 'other'} onClick={() => void act(story.repo, async () => { if (await openFromGitHub(story, session)) close(); })}>
                <b title={story.repo}>{name}{owner !== github?.login && <small> from {owner}</small>}</b>
                <span>{busy === story.repo ? 'Opening…' : kinds[story.kind] || new Date(story.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
              </button>;
            })}
            {!shown.length && <p>{q ? 'No matches.' : 'Nothing here to write in yet.'}</p>}
          </div>
          <p>A project needs a folder called <b>Manuscript</b> with its chapters as .md files. An empty one works too.</p>
        </>}
        {link && github?.signedIn && <p>It needs a folder called <b>Manuscript</b> with its chapters as .md files. An empty one works too.</p>}
        {!error && (busy === 'check' || busy === 'list') && <p>Looking on GitHub…</p>}
        {error && <p role="alert" className="account-error">{error}</p>}
        {error && github?.signedIn && !link && !stories && <button className="btn" onClick={() => void load()}>Try again</button>}
      </div>
    </div>
  </div>;
}
