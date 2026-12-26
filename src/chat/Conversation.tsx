import { memo, useDeferredValue, useLayoutEffect, useRef, useState } from 'react';
import type { ChatMessage } from '../../core/contract';
import { ChadAvatar } from '../chad/ChadAvatar';
import { Changes } from './Cards';
import { Markdown } from './Markdown';
import { PlayReply } from './Playback';
import type { Session, Thread } from './session';

type Props = { thread: Thread; session: Session };
const PAGE = 48;

export function Conversation(props: Props) {
  const { thread } = props;
  const loading = thread.use((s) => s.loading);
  const failed = thread.use((s) => s.failed);
  const empty = thread.use((s) => !s.history.length && !s.live);
  if (failed) return <div className="empty"><button className="btn" onClick={() => void thread.load()}>Try opening this chat again</button></div>;
  if (loading) return <div className="empty">Opening chat…</div>;
  if (empty) return <div className="chat-start">
    <ChadAvatar mood="idle" size={116} />
    <h1>What are we writing?</h1>
    <p>Tell me an idea, or select a passage in your book.</p>
  </div>;
  return <Timeline {...props} />;
}

// Move a half-window at a time. Measure one surviving row to preserve the exact reading
// position even across long passages, images and wrapped lines of different heights.
function Timeline({ thread, session }: Props) {
  const history = thread.use((s) => s.history);
  const jump = thread.use((s) => s.jump);
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(!jump);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const target = useRef<{ index: number; start: number } | null>(null);
  const [away, setAway] = useState(!!jump);
  const [start, setStart] = useState(() => Math.max(0, history.length - PAGE));
  const end = Math.min(history.length, start + PAGE);
  const last = Math.max(0, history.length - PAGE);
  const length = useRef(history.length);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const resize = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    resize.observe(el.firstElementChild!);
    return () => resize.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!jump) return;
    const history = thread.use.getState().history;
    const index = history.findIndex((m) => m.id === jump.id);
    if (index < 0) return;
    follow.current = false;
    anchor.current = null;
    setAway(true);
    target.current = { index, start: Math.max(0, Math.min(index - PAGE / 2, history.length - PAGE)) };
    setStart(target.current.start);
  }, [jump, thread]);

  useLayoutEffect(() => {
    const el = viewport.current!;
    const sent = history.length > length.current && history.at(-1)?.role === 'user';
    length.current = history.length;
    if (sent) { follow.current = true; setAway(false); }
    // Center the result before the browser can fire a bottom-edge scroll from the old window.
    if (target.current) {
      if (target.current.start !== start) return;
      const row = el.querySelector<HTMLElement>(`[data-index="${target.current.index}"]`);
      row?.scrollIntoView({ block: 'center' });
      row?.animate([{ background: 'var(--accent-soft)' }, { background: 'transparent' }], 1800);
      target.current = null;
    } else if (anchor.current) {
      const { node, top } = anchor.current;
      el.scrollTop += node.getBoundingClientRect().top - top;
      anchor.current = null;
    } else if (follow.current) {
      if (start !== last) setStart(last);
      else el.scrollTop = el.scrollHeight;
    }
  }, [history, last, start, jump]);

  function shift(next: number, index: number) {
    const node = viewport.current!.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!node || anchor.current) return;
    anchor.current = { node, top: node.getBoundingClientRect().top };
    setStart(next);
  }

  return <div className="chat-timeline">
    <div className="messages" ref={viewport} onScroll={(e) => {
      const el = e.currentTarget;
      if (target.current || !el.clientHeight) return;
      const bottom = el.scrollHeight - el.clientHeight - el.scrollTop;
      follow.current = end === history.length && bottom < 50;
      setAway(!follow.current);
      if (start && el.scrollTop < 120) shift(Math.max(0, start - PAGE / 2), start);
      else if (end < history.length && bottom < 120) shift(Math.min(last, start + PAGE / 2), end - 1);
    }}>
      <div className="message-list">
        {history.slice(start, end).map((message, i) => <div key={message.id} data-index={start + i}>
          <Message thread={thread} session={session} message={message} />
        </div>)}
        {end === history.length && <Live thread={thread} session={session} />}
      </div>
    </div>
    {away && <button className="to-latest" onClick={() => {
      follow.current = true;
      setAway(false);
      setStart(last);
      viewport.current!.scrollTop = viewport.current!.scrollHeight;
    }}>Latest reply ↓</button>}
  </div>;
}

function Live({ thread, session }: Props) {
  const live = thread.use((s) => s.live);
  const activity = thread.use((s) => s.compacting ? 'Saving our place…' : s.activity);
  if (!live) return null;
  return <Message thread={thread} session={session} message={live} activity={activity} />;
}

const Message = memo(function Message({ message, session, thread, activity }: Props & { message: ChatMessage; activity?: string }) {
  const text = useDeferredValue(message.text);
  if (message.role === 'user') return <article className="user-message">
    {message.passage && <blockquote><b>{message.passage.title}</b>{message.passage.text}</blockquote>}
    {message.attachments?.map((a, i) => <div className="file-name" key={i}>{a.name}</div>)}
    {text}
  </article>;
  const live = message.status === 'streaming';
  return <article className="chad-message">
    <div className="reply-head"><ChadAvatar mood={live ? text ? 'talking' : 'thinking' : 'idle'} size={34} /><strong>Chad</strong>
      {live && <span className="chat-activity" role="status">{activity || (text ? 'Writing…' : 'Thinking…')}</span>}
      {!live && text && <PlayReply id={message.id} text={text} />}
    </div>
    {text && <Markdown text={text} />}
    {message.changes && <Changes changes={message.changes} messageId={message.id} session={session} thread={thread} />}
    {message.status === 'stopped' && <small>Stopped</small>}
    {message.status === 'error' && <p className="chat-error" role="alert">{message.error || 'Chad couldn’t finish this reply. Try again.'}</p>}
  </article>;
});
