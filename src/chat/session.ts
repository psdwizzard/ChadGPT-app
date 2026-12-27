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

// Only the streaming row subscribes to `live`. History keeps its identity across every delta.
export class Thread {
  readonly use = create<ThreadState>(() => ({
    history: [], loading: true, failed: false, compacting: false, sending: false,
    draft: { text: '', attachments: [], uploading: false },
  }));
  private queued: TurnEvent[] = [];
  private activityId?: string;
  constructor(readonly id: string) {}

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
  requests: SpendRequest[];
  filing?: FilingStatus;
  failed: boolean;
  creating: boolean;
  showBook: boolean;
};

export class Session {
  readonly use = create<SessionState>(() => ({ chats: [], requests: [], failed: false, creating: false, showBook: false }));
  private threads = new Map<string, Thread>();

  async start() {
    this.use.setState({ failed: false });
    try {
      const chats = await api.listChats();
      void api.filingStatus().then((filing) => this.use.setState({ filing }), report);
      chats.sort((a, b) => b.updatedAt - a.updatedAt);
      this.use.setState({ chats });
      const { pendingChat: wanted, pendingDraft } = useStore.getState();
      useStore.getState().set({ pendingChat: null, pendingDraft: null });
      const first = chats.find((c) => c.id === wanted) ?? chats.find((c) => !c.archived);
      if (first && wanted !== 'new') this.open(first.id);
      else await this.create();
      if (pendingDraft) this.use.getState().current?.edit({ text: pendingDraft });
    } catch (error) {
      this.use.setState({ failed: true });
      report(error);
    }
  }

  /** Chats where Chad is replying right now. */
  busy() {
    return [...this.threads].filter(([, thread]) => thread.use.getState().live).map(([id]) => id);
  }

  async create() {
    if (this.use.getState().creating) return;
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
      current = new Thread(id);
      this.threads.set(id, current);
      void current.load();
    }
    current.use.setState({ jump: messageId ? { id: messageId } : undefined });
    this.use.setState({ current, showBook: false });
  }

  update(chat: ChatInfo) {
    const chats = this.use.getState().chats.filter((c) => c.id !== chat.id);
    chats.push(chat);
    this.use.setState({ chats: chats.sort((a, b) => b.updatedAt - a.updatedAt) });
  }

  event(event: ChadEvent) {
    if (event.type === 'chat-updated') this.update(event.chat);
    else if (event.type === 'filing') this.use.setState({ filing: event.status });
    else if (event.type === 'spend-request') {
      this.use.setState((s) => ({ requests: [...s.requests, event.request] }));
    } else if ('chatId' in event) {
      this.threads.get(event.chatId)?.event(event);
      if (event.type === 'chat-done') this.use.setState((s) => ({ requests: s.requests.filter((r) => r.chatId !== event.chatId) }));
    } else if (event.type === 'story-changed' && event.change?.kind === 'clipped') {
      useStore.getState().toast(event.change.summary, 'success');
    }
  }
}
