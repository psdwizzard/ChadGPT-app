// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { ChadEvent, ChatInfo, ChatMessage, SendInput, StoryChange } from '../core/contract';
import type { Doc } from '../core/types';
import { Markdown } from '../src/chat/Markdown';
import { bookPages, passage } from '../src/chat/Book';
import { dispatch, Session, sessionFor, sessions, Thread, useWork } from '../src/chat/session';
import { flushEditors, pendingSections, reloadStory, useStore } from '../src/app/store';

// Browser fixture too: bundled only by the test harness, never imported by the app.
export function fakeBridge() {
  const listeners = new Set<(event: ChadEvent) => void>();
  const emit = (event: ChadEvent) => listeners.forEach((fn) => fn(event));
  let lock: ((value: boolean) => Promise<void>) | undefined;
  const theme = new URLSearchParams(location.search).get('theme') || 'dark';
  const chats: ChatInfo[] = ['The keeper’s secret', 'An ending for the twins', 'The island at low tide', 'A name for the ship', 'Before the storm', 'Notes from the voyage'].map((title, i) => ({
    id: String(i), title, createdAt: 1, updatedAt: 100 - i, brain: 'chatgpt',
  }));
  const change: StoryChange = { id: 'light', title: 'Mara Bell', path: 'Characters/Mara.md', docType: 'character', summary: 'Mara keeps the light burning for her sister.', kind: 'filed', certainty: 'idea' };
  const docs: Doc[] = [
    { path: 'Manuscript/tide.md', meta: { id: 'a', title: 'The Last Crossing', type: 'text' }, body: 'The sea had taken the road again. By morning, only the tops of the fence posts would show, a crooked line of black stitches running out into the grey.\n\nMara stood on the last dry stone and listened. For the first time in seventeen years, the bell on the far shore was ringing.\n\nShe should have gone back to the house. She should have bolted the door and put the kettle on. Instead, she took off her shoes.\n\n“About time,” she said.\n\nThe wind carried her words out over the water. From somewhere beyond the rocks came the soft knock of an oar against a wooden hull.' },
    { path: 'Manuscript/light.md', meta: { id: 'b', title: 'A Light in the Fog', type: 'text' }, body: 'Nobody came to the landing.' },
    { path: change.path, meta: { id: 'c', title: change.title, type: 'character' }, body: 'Keeper of the light.' },
    { path: 'World/Locations/house.md', meta: { id: 'd', title: 'The lighthouse', type: 'location' }, body: 'A mile from the shore at low tide.' },
    { path: 'Ideas/ending.md', meta: { id: 'e', title: 'Ending', type: 'note' }, body: 'Her sister returns.' },
  ];
  const binder = { path: '', name: '', kind: 'folder' as const, title: '', type: 'folder', children: docs.map((d) => ({ ...d.meta, path: d.path, name: d.path, kind: 'doc' as const })) };
  const count = Number(new URLSearchParams(location.search).get('count')) || 4;
  const history: ChatMessage[] = Array.from({ length: count }, (_, i) => ({
    id: String(i), role: i % 2 ? 'assistant' : 'user', createdAt: i, status: 'done',
    text: i < count - 4 ? `Passage ${i}: The fog rolled across the harbour.` : [
      'Why would Mara stay on the island for so long?',
      'What if the lighthouse is a **promise**? Her sister left in the dark. Mara swore she’d always be able to find her way home.',
      'I like that. How can we hint at it in the opening?',
      'Give her a small, habitual gesture. No explanation yet.\n\n> Before she stepped into the water, Mara glanced up at the lamp. Still burning. Good.\n\nThat’s enough for now. Let the reader wonder who she’s keeping it lit for.',
    ][i - count + 4],
    changes: i === count - 1 ? [change] : undefined,
  }));
  let active: ChatMessage;
  const bridge: NonNullable<Window['gitscribe']> = {
    platform: 'win32', blur() {},
    onChadEvent(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
    onStoryLock(cb) { lock = cb; },
    async invoke(name, ...args) {
      switch (name) {
        case 'getPrefs': case 'setPrefs': return { onboarded: true, brain: 'chatgpt', voice: 'bray', voiceSpeed: 1, autoRead: false };
        case 'appState': return { recent: ['Lighthouse'], theme, lastProject: 'Lighthouse' };
        case 'openProject': return { root: 'Lighthouse', settings: { name: 'Salt & Stone', statuses: [], labels: [], collections: [], targets: {} } };
        case 'syncState': return { state: 'no-remote' };
        case 'setTheme': case 'closeProject': return;
        case 'listVoices': return [{ id: 'bray', name: 'Bray', builtIn: true }];
        case 'brainStatus': return [{ id: 'chatgpt', signedIn: true }, { id: 'claude', signedIn: true }];
        case 'brainModels': return [{ brain: args[0], id: 'small', label: `${args[0]} small`, efforts: ['low', 'high'] }];
        case 'binder': return binder;
        case 'projects': return [];
        case 'filingStatus': case 'stopFiling': case 'resumeFiling': return { active: false, label: '', left: 0 };
        case 'readDoc': return structuredClone(docs.find((d) => d.path === args[0]));
        case 'saveDoc': { const doc = args[0] as Doc; docs[docs.findIndex((d) => d.path === doc.path)] = doc; return; }
        case 'getComments': return [];
        case 'allDocs': return docs;
        case 'listChats': return structuredClone(chats);
        case 'createChat': {
          const chat: ChatInfo = { brain: 'chatgpt', id: String(chats.length), title: 'New chat', createdAt: Date.now(), updatedAt: Date.now() };
          chats.push(chat);
          return structuredClone(chat);
        }
        case 'updateChat': {
          const chat = Object.assign(chats.find((c) => c.id === args[0])!, args[1]);
          emit({ type: 'chat-updated', chat: structuredClone(chat) });
          return structuredClone(chat);
        }
        case 'searchChats': return history.filter((m) => m.text.includes(String(args[0]))).slice(0, 20).map((m) => ({ chatId: '0', chatTitle: chats[0].title, messageId: m.id, snippet: m.text }));
        case 'readChat': return args[0] === '0' ? history.slice() : [];
        case 'attachFile': return { name: args[1], mime: args[2], path: `assets/${args[1]}` };
        case 'sendMessage': {
          const input = args[0] as SendInput;
          active = { id: `reply-${Date.now()}`, text: '', createdAt: Date.now(), role: 'assistant', status: 'streaming' };
          emit({ type: 'chat-delta', chatId: input.chatId, messageId: active.id, text: 'The **last** crossing.' });
          if (input.text === 'picture') emit({ type: 'spend-request', request: { id: 'price', chatId: input.chatId, title: 'Draw a lighthouse', model: 'Ink', priceUsd: 0.04 } });
          return { user: { ...input, id: `writer-${Date.now()}`, status: 'done', role: 'user' }, assistant: active };
        }
        case 'answerSpend': case 'stopTurn': emit({ type: 'chat-done', chatId: name === 'stopTurn' ? String(args[0]) : '0', message: { ...active, status: 'stopped', text: 'The **last** crossing.' } }); return;
        case 'acceptIdea': case 'undoChange': {
          await lock?.(true);
          docs[2] = { ...docs[2], body: name === 'acceptIdea' ? change.summary : 'Keeper of the light.' };
          emit({ type: 'story-changed', paths: [change.path] });
          await lock?.(false);
          return { ...change, certainty: 'canon', undone: name === 'undoChange' };
        }
        default: throw new Error(`Unexpected call: ${name}`);
      }
    },
  };
  window.gitscribe = bridge;
  return { docs, binder, emit, change, history, bridge };
}

afterEach(() => {
  delete window.gitscribe;
  useStore.setState(useStore.getInitialState(), true);
  useWork.setState(useWork.getInitialState(), true);
  sessions.clear();
  pendingSections.clear();
  vi.restoreAllMocks();
});

describe('conversation', () => {
  it('keeps early deltas, does not rebuild history per token, then uses the final message verbatim', async () => {
    const { bridge, change, emit } = fakeBridge();
    const thread = new Thread('0');
    bridge.onChadEvent((event) => { if ('chatId' in event) thread.event(event); });
    await thread.load();
    thread.edit({ text: 'One more.' });
    await thread.send();
    const { history, live } = thread.use.getState();
    expect(live?.text).toBe('The **last** crossing.');
    const ids = { chatId: '0', messageId: live!.id };
    emit({ type: 'chat-delta', ...ids, text: ' New.' });
    emit({ type: 'chat-change', ...ids, change });
    expect(thread.use.getState().history).toBe(history);
    expect(thread.use.getState().live?.changes).toEqual([change]);
    emit({ type: 'chat-done', chatId: '0', message: { ...live!, text: 'Complete.', status: 'done' } });
    expect(thread.use.getState().history.at(-1)?.text).toBe('Complete.');
    expect(thread.use.getState().live).toBeUndefined();
  });

  it('keeps a draft isolated across chat switches and retires unanswered spend requests on stop', async () => {
    const { bridge } = fakeBridge();
    const session = new Session();
    sessions.set('', session);
    bridge.onChadEvent(dispatch);
    await session.start();
    const thread = session.use.getState().current!;
    await vi.waitFor(() => expect(thread.use.getState().loading).toBe(false));
    thread.edit({ text: 'picture' });
    session.open('1');
    expect(session.use.getState().current?.use.getState().draft.text).toBe('');
    session.open('0');
    await thread.send();
    expect(useWork.getState().requests[0]?.priceUsd).toBe(0.04);
    await bridge.invoke('stopTurn', '0');
    expect(useWork.getState().requests).toEqual([]);
    expect(thread.use.getState().history.at(-1)?.status).toBe('stopped');
  });

  it('keeps a reply, a draft and a charge from a book left behind, and marks what finished there', async () => {
    const { bridge, emit } = fakeBridge();
    bridge.onChadEvent(dispatch);
    const info = (root: string, name: string) => ({ root, settings: { name, version: 1 as const, statuses: [], labels: [] }, target: { branch: 'main', folder: '', pullRequest: false } });
    const book = info('Lighthouse', 'Salt & Stone');
    useStore.setState({ project: book });
    const session = sessionFor(book);
    await session.start();
    const thread = session.use.getState().current!;
    await vi.waitFor(() => expect(thread.use.getState().loading).toBe(false));
    thread.edit({ text: 'Go on.' });
    await thread.send();
    thread.edit({ text: 'Not sent yet' });
    expect(useWork.getState().working).toEqual({ 0: 'Lighthouse' });
    const id = thread.use.getState().live!.id;
    useStore.setState({ project: info('Other', 'Other') });
    const at = { chatId: '0', messageId: id, root: 'Lighthouse' };
    emit({ type: 'chat-delta', ...at, text: ' More.' });
    emit({ type: 'spend-request', root: 'Lighthouse', request: { id: 'p', chatId: '0', title: 'Draw', model: 'Ink' } });
    expect(useWork.getState().requests).toMatchObject([{ id: 'p', root: 'Lighthouse' }]);
    emit({ type: 'chat-done', chatId: '0', root: 'Lighthouse', message: { id, role: 'assistant', text: 'The end.', createdAt: 1, status: 'done' } });
    expect(useWork.getState()).toEqual({ working: {}, fresh: { 0: 'Lighthouse' }, requests: [] });
    expect(useStore.getState().toasts.at(-1)?.text).toBe('Chad finished “The keeper’s secret” in Salt & Stone.');
    useStore.setState({ project: book });
    expect(sessionFor(book)).toBe(session);
    await session.start();
    expect(session.use.getState().current).toBe(thread);
    expect(thread.use.getState()).toMatchObject({ draft: { text: 'Not sent yet' } });
    expect(thread.use.getState().history.at(-1)?.text).toBe('The end.');
    expect(useWork.getState().fresh).toEqual({});
  });

  it('renders formatting while refusing HTML, scripts, remote images and unsafe links', () => {
    const text = '**safe** [bad](javascript:alert(1)) ![beacon](https://example.com)\n\n<img src=x onerror=alert(1)><script>alert(2)</script>';
    const html = renderToStaticMarkup(createElement(Markdown, { text }));
    expect(html).toContain('<strong>safe</strong>');
    expect(html).not.toMatch(/<img|<script|href=/);
  });
});

describe('book', () => {
  it('uses binder order, excludes special editors and keeps repeated passage context bounded', () => {
    const { binder, docs } = fakeBridge();
    binder.children.push({ ...binder.children[0], type: 'strings' });
    const pages = bookPages(binder);
    expect(pages.Book.map((p) => p.title)).toEqual(['The Last Crossing', 'A Light in the Fog']);
    expect(pages.People[0].title).toBe('Mara Bell');
    expect(pages.Places[0].title).toBe('The lighthouse');
    expect(pages.Notes[0].title).toBe('Ending');
    const editor = new Editor({ extensions: [StarterKit], content: `<p>${'a'.repeat(500)}<strong>Mara</strong>${'b'.repeat(500)}</p>` });
    editor.commands.setTextSelection({ from: 501, to: 505 });
    expect(passage(editor, docs[0])).toMatchObject({ text: 'Mara', before: 'a'.repeat(400), after: 'b'.repeat(400), docId: 'a' });
    editor.destroy();
  });

  it('waits for every pending editor and reloads only the changed open page without dirtying it', async () => {
    const { docs, bridge } = fakeBridge();
    const store = useStore.getState();
    await store.setProject({ root: 'Lighthouse', settings: { name: 'Test', version: 1, statuses: [], labels: [] }, target: { branch: 'main', folder: '', pullRequest: false } });
    store.setBody('Still typing');
    const pending = Promise.withResolvers<void>();
    const flush = async () => { await pending.promise; pendingSections.delete(flush); };
    pendingSections.add(flush);
    let done = false;
    const result = flushEditors().then(() => { done = true; });
    await vi.waitFor(() => expect(docs[0].body).toBe('Still typing'));
    expect(done).toBe(false);
    pending.resolve();
    await result;
    const version = useStore.getState().docVersion;
    await reloadStory([docs[1].path]);
    expect(useStore.getState().docVersion).toBe(version);
    await bridge.invoke('saveDoc', { ...docs[0], body: 'Edited outside' });
    await reloadStory([docs[0].path]);
    expect(useStore.getState().doc?.body).toBe('Edited outside');
    expect(useStore.getState().dirty).toBe(false);
  });

  it('declines the story lock instead of losing a failed save', async () => {
    const { docs, bridge } = fakeBridge();
    useStore.setState({ doc: docs[0], dirty: true });
    vi.spyOn(bridge, 'invoke').mockRejectedValue(new Error('Disk full'));
    await expect(flushEditors()).rejects.toThrow('could not be saved');
    expect(useStore.getState().dirty).toBe(true);
  });
});
