import { useState } from 'react';
import type { SpendAnswer, SpendRequest, StoryChange } from '../../core/contract';
import { api } from '../app/api';
import { assetUrl } from '../app/paths';
import { useStore } from '../app/store';
import { Icon } from './Icon';
import { PictureFor } from './Picture';
import { report, sessions, useWork, type Session, type Thread } from './session';

export function Spend({ request }: { request: SpendRequest & { root?: string } }) {
  const [busy, setBusy] = useState(false);
  const project = useStore((s) => s.project);
  const from = sessions.get(request.root ?? project?.root ?? '');
  const chat = from?.use.getState().chats.find((c) => c.id === request.chatId)?.title;
  async function answer(choice: SpendAnswer) {
    setBusy(true);
    try {
      await api.answerSpend(request.id, choice);
      useWork.setState((s) => ({ requests: s.requests.filter((r) => r.id !== request.id && choice !== 'all' && !(choice === 'chat' && r.chatId === request.chatId)) }));
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  const price = request.priceUsd;
  const cost = price === undefined ? 'Price unknown' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 6 }).format(price);
  return <div className="modal-back">
    <section className="modal spend-card" role="alertdialog" aria-label="Allow a charge?">
      <div className="body">
        <small>{from && from.root !== project?.root ? `${from.name}: ${chat}` : chat}</small>
        <h2>{request.title}</h2>
        <p>{request.model} · {cost}</p>
        <p>{price === undefined ? 'fal hasn’t given a price. You may still be charged.' : 'This will use your fal balance.'}</p>
      </div>
      <footer>
        <button className="btn primary" disabled={busy} onClick={() => void answer('once')}>Allow</button>
        <button className="btn" disabled={busy} onClick={() => void answer('chat')}>Always allow for this chat</button>
        <button className="btn" disabled={busy} onClick={() => void answer('all')}>Always allow for all chats</button>
        <button autoFocus className="btn ghost" disabled={busy} onClick={() => void answer('deny')}>No thanks</button>
      </footer>
    </section>
  </div>;
}

const nouns: Record<string, [string, string]> = {
  scene: ['chapter', 'chapters'], text: ['page', 'pages'], character: ['person', 'people'], location: ['place', 'places'], faction: ['group', 'groups'],
  item: ['object', 'objects'], event: ['event', 'events'], lore: ['lore entry', 'lore entries'], note: ['note', 'notes'],
};

/** A few changes show as cards. An import makes hundreds, so those fold into one line; ideas always stay in view. */
export function Changes({ changes, ...rest }: { changes: StoryChange[]; messageId: string; thread: Thread; session: Session }) {
  const [open, setOpen] = useState(false);
  const show = (change: StoryChange) => <Change key={change.id} change={change} {...rest} />;
  if (changes.length <= 6) return <>{changes.map(show)}</>;
  const loose = changes.filter((c) => !c.undone && (c.certainty === 'idea' || c.kind === 'media'));
  const folded = changes.filter((c) => !loose.includes(c));
  const made = new Map<string, number>();
  for (const c of folded) if (c.kind === 'created' && !c.undone) made.set(c.docType, (made.get(c.docType) ?? 0) + 1);
  const updates = folded.filter((c) => c.kind !== 'created' && !c.undone).length;
  const label = [...made].map(([type, n]) => `${n} ${(nouns[type] ?? ['page', 'pages'])[n === 1 ? 0 : 1]}`);
  if (updates) label.push(`${updates} ${updates === 1 ? 'update' : 'updates'}`);
  return <>
    {loose.map(show)}
    {folded.length > 0 && <div className="change-group">
      <button aria-expanded={open} onClick={() => setOpen(!open)}><Icon name={open ? 'down' : 'right'} size={15} /><span>Added {label.join(', ') || 'nothing, all undone'}</span></button>
      {open && folded.map(show)}
    </div>}
  </>;
}

function Change({ change, messageId, thread, session }: { change: StoryChange; messageId: string; thread: Thread; session: Session }) {
  const [busy, setBusy] = useState(false);
  const idea = change.certainty === 'idea';
  const media = change.kind === 'media';
  const src = media ? assetUrl(change.path) : '';
  async function apply(accept: boolean) {
    setBusy(true);
    try {
      const result = await (accept ? api.acceptIdea : api.undoChange)(thread.id, messageId, change.id);
      thread.change(messageId, result);
    } catch (error) { report(error); }
    finally { setBusy(false); }
  }
  return <div className={`change-card${change.undone ? ' undone' : ''}`}>
    <div className="change-title"><Icon name={change.undone ? 'undo' : idea ? 'pen' : 'check'} size={15} />
      {media || change.undone ? <strong>{change.title}</strong> : <button onClick={() => {
        session.use.setState({ showBook: true });
        void useStore.getState().select(change.path, 'doc');
      }}>{change.title}</button>}
      <small>{change.undone ? 'Undone' : idea ? 'Idea' : 'Saved'}</small>
    </div>
    <p>{change.summary}</p>
    {media && !change.undone && (/\.(mp4|webm|mov)$/i.test(src) ? <video controls src={src} /> : /\.(wav|mp3|m4a|ogg|flac)$/i.test(src) ? <audio controls src={src} /> : <img loading="lazy" src={src} alt={change.title} />)}
    {!change.undone && <div className="change-actions">
      <button disabled={busy} onClick={() => void apply(false)}>Undo</button>
      {change.docType === 'image' && media && <PictureFor image={change.path} onDone={() => session.use.setState({ showBook: true })} />}
      {idea && <button className="accept" disabled={busy} onClick={() => void apply(true)}>Accept</button>}
    </div>}
  </div>;
}
