import { create } from 'zustand';
import type { Attachment, ChadEvent, ChatInfo, ChatMessage, FilingStatus, PassageRef, SpendRequest, StoryChange } from '../../core/contract';
import { api } from '../app/api';
import { useStore } from '../app/store';

export function report(error: unknown) {
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method .*?: (?:Error: )?/, '') : '';
  useStore.getState().toast(message || 'That didn’t work. Please try again.', 'error');
}

type Draft = { text: string; passage?: PassageRef; attachments: Attachment[]; uploading: boolean };
type TurnEvent = Extract<ChadEvent, { chatId: string }>;
type ThreadState = {
  history: ChatMessage[];
  live?: ChatMessage;
  activity?: string;
  compacting: boolean;
  sending: boolean;
  loading: boolean;
  failed: boolean;
  draft: Draft;
  jump?: { id: string };
};

function withChange(message: ChatMessage, change: StoryChange) {
  const changes = [...(message.changes ?? [])];
  const i = changes.findIndex((c) => c.id === change.id);
  if (i === -1) changes.push(change);
  else changes[i] = change;
  return { ...message, changes };
}

/** What Chad is doing in every book. Values are the book a chat belongs to. */
export const useWork = create<{
  working: Record<string, string>;
  /** Finished while the writer was looking at something else. */
  fresh: Record<string, string>;
  requests: (SpendRequest & { root?: string })[];
}>(() => ({ working: {}, fresh: {}, requests: [] }));

function mark(kind: 'working' | 'fresh', id: string, root?: string) {
  const { [id]: old, ...rest } = useWork.getState()[kind];
  if (old !== root) useWork.setState({ [kind]: root === undefined ? rest : { ...rest, [id]: root } });
}

// Only the streaming row subscribes to `live`. History keeps its identity across every delta.
export class Thread {
  readonly use = create<ThreadState>(() => ({
    history: [], loading: true, failed: false, compacting: false, sending: false,
    draft: { text: '', attachments: [], uploading: false },
  }));
  private queued: TurnEvent[] = [];
  private activityId?: string;
  constructor(readonly id: string, root = '') {
    this.use.subscribe(({ live, sending }) => mark('working', id, live || sending ? root : undefined));
  }

  async load() {
    this.use.setState({ loading: true, failed: false });
    try {
      const history = await api.readChat(this.id);
      const live = history.at(-1)?.status === 'streaming' ? history.pop() : undefined;
      this.use.setState({ history, live, loading: false });
      for (const event of this.queued.splice(0)) this.event(event);
    } catch (error) {
      this.use.setState({ loading: false, failed: true });
      report(error);
    }
  }

  edit(patch: Partial<Draft>) {
    this.use.setState((s) => ({ draft: { ...s.draft, ...patch } }));
  }

  async send() {
    const { draft, sending, live, loading, failed } = this.use.getState();
    if ((!draft.text.trim() && !draft.passage && !draft.attachments.length) || sending || live || loading || failed || draft.uploading) return;
    this.use.setState({ sending: true });
    try {
      const { text, passage, attachments } = draft;
      const { user, assistant } = await api.sendMessage({ chatId: this.id, text, passage, attachments });
      this.use.setState((s) => ({
        history: [...s.history, user], live: assistant, jump: undefined, sending: false,
        draft: { text: '', attachments: [], uploading: false },
      }));
      // IPC events can beat the response containing the two message ids.
      for (const event of this.queued.splice(0)) this.event(event);
    } catch (error) {
      this.queued.length = 0;
      this.use.setState({ sending: false });
      report(error);
    }
  }

  change(messageId: string, change: StoryChange) {
    const { live, history } = this.use.getState();
    if (live?.id === messageId) this.use.setState({ live: withChange(live, change) });
    else this.use.setState({ history: history.map((m) => m.id === messageId ? withChange(m, change) : m) });
  }

  event(event: TurnEvent) {
    const { loading, sending, live, history } = this.use.getState();
    if (loading || sending) {
      this.queued.push(event);
      return;
    }
    if (event.type === 'chat-compacting') {
      this.use.setState({ compacting: event.active });
    } else if (event.type === 'chat-done') {
      if (live && live.id !== event.message.id) return;
      // The organizer can add a card between the reply being saved and arriving here.
      const extra = live?.changes?.filter((c) => !event.message.changes?.some((saved) => saved.id === c.id)) ?? [];
      const message = extra.length ? { ...event.message, changes: [...(event.message.changes ?? []), ...extra] } : event.message;
      const next = live ? [...history, message] : history.map((m) => m.id === message.id ? message : m);
      this.use.setState({ history: next, live: undefined, activity: undefined, compacting: false });
    } else if (event.type === 'chat-change') {
      this.change(event.messageId, event.change);
    } else if (live?.id === event.messageId) {
      if (event.type === 'chat-delta') this.use.setState({ live: { ...live, text: live.text + event.text } });
      else if (event.status === 'running') {
        this.activityId = event.id;
        this.use.setState({ activity: event.label });
      } else if (event.id === this.activityId) this.use.setState({ activity: undefined });
    }
  }
}

type SessionState = {
  chats: ChatInfo[];
  current?: Thread;
  filing?: FilingStatus;
  failed: boolean;
  creating: boolean;
  showBook: boolean;
};

export class Session {
  readonly use = create<SessionState>(() => ({ chats: [], failed: false, creating: false, showBook: false }));
  private threads = new Map<string, Thread>();
  constructor(readonly root = '', public name = '') {}

  async start() {
    this.use.setState({ failed: false });
    try {
      const chats = await api.listChats();
      if (!this.here) return; // the writer has already moved on to another book
      void api.filingStatus().then((filing) => this.use.setState({ filing }), report);
      chats.sort((a, b) => b.updatedAt - a.updatedAt);
      this.use.setState({ chats });
      const { pendingChat: wanted, pendingDraft } = useStore.getState();
      useStore.getState().set({ pendingChat: null, pendingDraft: null });
      const last = this.use.getState().current?.id;
      const first = chats.find((c) => c.id === wanted) ?? chats.find((c) => c.id === last && !c.archived) ?? chats.find((c) => !c.archived);
      if (first && wanted !== 'new') this.open(first.id);
      else await this.create();
      if (pendingDraft) this.use.getState().current?.edit({ text: pendingDraft });
    } catch (error) {
      this.use.setState({ failed: true });
      report(error);
    }
  }

  /** The writer is looking at this book. */
  private get here() {
    return (useStore.getState().project?.root ?? '') === this.root;
  }

  async create() {
    if (this.use.getState().creating || !this.here) return;
    this.use.setState({ creating: true });
    try {
      const chat = await api.createChat();
      this.update(chat);
      this.open(chat.id);
    } catch (error) {
      this.use.setState({ failed: !this.use.getState().current });
      report(error);
    } finally {
      this.use.setState({ creating: false });
    }
  }

  open(id: string, messageId?: string) {
    // Drop inactive histories. Keep unsent drafts and background turns until they finish.
    for (const [key, thread] of this.threads) {
      const { draft, live, sending } = thread.use.getState();
      if (key !== id && !sending && !live && !draft.text && !draft.passage && !draft.uploading && !draft.attachments.length) this.threads.delete(key);
    }
    let current = this.threads.get(id);
    if (!current) {
      current = new Thread(id, this.root);
      this.threads.set(id, current);
      void current.load();
    }
    current.use.setState({ jump: messageId ? { id: messageId } : undefined });
    this.use.setState({ current, showBook: false });
    mark('fresh', id);
  }

  update(chat: ChatInfo) {
    const chats = this.use.getState().chats.filter((c) => c.id !== chat.id);
    chats.push(chat);
    this.use.setState({ chats: chats.sort((a, b) => b.updatedAt - a.updatedAt) });
  }

  event(event: ChadEvent) {
    if (event.type === 'chat-updated') this.update(event.chat);
    else if (event.type === 'filing') this.use.setState({ filing: event.status });
    else if ('chatId' in event) {
      this.threads.get(event.chatId)?.event(event);
      const { current, chats } = this.use.getState();
      if (event.type !== 'chat-done' || event.message.status === 'stopped' || (this.here && current?.id === event.chatId)) return;
      mark('fresh', event.chatId, this.root);
      const chat = `“${chats.find((c) => c.id === event.chatId)?.title ?? 'a chat'}”${this.here ? '' : ` in ${this.name}`}`;
      if (event.message.status === 'error') useStore.getState().toast(`Chad had a problem with ${chat}.`, 'error');
      else useStore.getState().toast(`Chad finished ${chat}.`, 'success');
    } else if (event.type === 'story-changed' && event.change?.kind === 'clipped') {
      useStore.getState().toast(event.change.summary, 'success');
    }
  }
}

/** One for each book opened since the app started, so replies, drafts and cards keep arriving in all of them. */
export const sessions = new Map<string, Session>();

export function sessionFor({ root, settings }: { root: string; settings: { name: string } }) {
  const session = sessions.get(root) ?? new Session(root);
  session.name = settings.name;
  sessions.set(root, session);
  return session;
}

export function dispatch(event: ChadEvent) {
  if (event.type === 'spend-request') useWork.setState((s) => ({ requests: [...s.requests, { ...event.request, root: event.root }] }));
  else if (event.type === 'chat-done') useWork.setState((s) => ({ requests: s.requests.filter((r) => r.chatId !== event.chatId) }));
  sessions.get(event.root ?? useStore.getState().project?.root ?? '')?.event(event);
}
