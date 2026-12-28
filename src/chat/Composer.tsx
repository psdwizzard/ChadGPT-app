import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { BrainId, BrainModel, ChatInfo, Effort } from '../../core/contract';
import { api } from '../app/api';
import { countWords } from '../../core/doc';
import { Icon } from './Icon';
import { pastedFile } from './paste';
import { report, type Session, type Thread } from './session';
import { keptEffort, modelInUse, Thinking } from './Thinking';

type Props = { session: Session; thread: Thread; chat: ChatInfo };
const brains = { chatgpt: 'ChatGPT', claude: 'Claude' };

function Models({ chat, session, disabled }: Omit<Props, 'thread'> & { disabled: boolean }) {
  const [models, setModels] = useState<BrainModel[]>([]);
  const [busy, setBusy] = useState(false);
  const [signingIn, setSigningIn] = useState<BrainId>();
  const [signedIn, setSignedIn] = useState<BrainId[]>([]);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    void api.brainStatus().then(async (statuses) => {
      const connected = statuses.filter((s) => s.signedIn).map((s) => s.id);
      if (active) setSignedIn(connected);
      const lists = await Promise.all(connected.map((id) => api.brainModels(id).catch(() => [])));
      if (active) setModels(lists.flat());
    }, report);
    return () => { active = false; };
  }, [refresh]);
  async function choose(value: string) {
    const [brain, model] = JSON.parse(value) as [BrainId, string];
    setBusy(true);
    try {
      if (!signedIn.includes(brain)) {
        if (!confirm(`Set up ${brains[brain]} and sign in through your browser?`)) return;
        const status = (await api.brainStatus()).find((s) => s.id === brain);
        if (!status?.installed) await api.installBrain(brain);
        setSigningIn(brain);
        if (!(await api.signInBrain(brain)).signedIn) return;
        setRefresh((n) => n + 1);
      }
      const next = { brain, model: model || undefined };
      const choice = { ...next, effort: keptEffort(modelInUse(models, next), chat.effort) };
      session.update(await api.updateChat(chat.id, choice));
      await api.setPrefs(choice);
    } catch (error) { report(error); }
    finally { setBusy(false); setSigningIn(undefined); }
  }
  async function think(effort?: Effort) {
    try {
      session.update(await api.updateChat(chat.id, { effort }));
      await api.setPrefs({ effort });
    } catch (error) { report(error); }
  }
  const current = models.find((m) => m.brain === chat.brain && m.id === chat.model);
  const selected = JSON.stringify([chat.brain, chat.model || '']);
  if (signingIn) return <button className="btn ghost" onClick={() => void api.cancelSignIn(signingIn).catch(report)}>Cancel sign-in</button>;
  if (busy) return <span>Getting ready…</span>;
  return <><label className="model-picker">
    <span>{current?.label ?? (chat.model || brains[chat.brain])}</span><Icon name="down" size={14} />
    <select aria-label="Model" value={selected} disabled={disabled || busy} onChange={(e) => void choose(e.target.value)}>
      {chat.model && !current && <option value={selected}>{chat.model}</option>}
      {Object.entries(brains).map(([brain, name]) => <optgroup key={brain} label={name}>
        <option value={JSON.stringify([brain, ''])}>{name} default</option>
        {!signedIn.includes(brain as BrainId) && <option value={JSON.stringify([brain, null])}>Sign in to {name}…</option>}
        {models.filter((m) => m.brain === brain).map((m) => <option key={m.id} value={JSON.stringify([brain, m.id])}>{m.label}</option>)}
      </optgroup>)}
    </select>
  </label>
  <Thinking className="thinking-picker" model={modelInUse(models, chat)} effort={chat.effort} disabled={disabled} onChange={(effort) => void think(effort)} /></>;
}

export function Composer({ thread, chat, session }: Props) {
  const draft = thread.use((s) => s.draft);
  const pending = thread.use((s) => s.sending || s.loading || s.failed);
  const streaming = thread.use((s) => !!s.live);
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const [drag, setDrag] = useState(false);
  const [stopping, setStopping] = useState(false);
  useLayoutEffect(() => {
    if (!area.current) return;
    area.current.style.height = 'auto';
    area.current.style.height = `${area.current.scrollHeight}px`;
  }, [draft.text]);
  useEffect(() => {
    if (!pending) area.current?.focus({ preventScroll: true });
  }, [pending]);
  async function attach(files: File[]) {
    if (!files.length || draft.uploading || pending) return;
    thread.edit({ uploading: true });
    for (const file of files) {
      try {
        if (file.size > 95 * 1024 * 1024) throw new Error('Choose a file smaller than 95 MB.');
        const data = new Uint8Array(await file.arrayBuffer());
        const saved = await api.attachFile(data, file.name, file.type || 'application/octet-stream', session.root);
        thread.edit({ attachments: [...thread.use.getState().draft.attachments, saved] });
      } catch (error) { report(error); }
    }
    thread.edit({ uploading: false });
  }
  if (chat.archived && !streaming) return <div className="archived-chat">This chat is archived. <button className="btn" onClick={() => void api.updateChat(chat.id, { archived: false }).then((updated) => session.update(updated), report)}>Restore</button></div>;
  return <div className={`composer${drag ? ' dragging' : ''}`}
    onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
    onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false); }}
    onDrop={(e) => { e.preventDefault(); setDrag(false); void attach([...e.dataTransfer.files]); }}>
    {draft.passage && <div className="pinned"><div><b>{draft.passage.title}</b><span>{draft.passage.text}</span></div>
      <button className="icon-btn" title="Remove passage" disabled={pending} onClick={() => thread.edit({ passage: undefined })}><Icon name="close" /></button>
    </div>}
    {(draft.attachments.length > 0 || draft.uploading) && <div className="chat-files">
      {draft.attachments.map((a, i) => <button key={i} title={`Remove ${a.name}`} disabled={pending} onClick={() => thread.edit({ attachments: draft.attachments.filter((_, j) => j !== i) })}><span>{a.name}</span><Icon name="close" size={14} /></button>)}
      {draft.uploading && 'Adding files…'}
    </div>}
    <textarea ref={area} id="chat-draft" rows={1} aria-label="Message Chad" placeholder="Message Chad…" value={draft.text} readOnly={pending}
      onChange={(e) => thread.edit({ text: e.target.value })}
      onPaste={(e) => {
        const text = e.clipboardData.getData('text/plain');
        // Word also puts a picture of the text on the clipboard, so look at the words first.
        if (text.length >= 4000) {
          e.preventDefault();
          const { text: kept, ext } = pastedFile(text, e.clipboardData.getData('text/html'));
          void attach([new File([kept], `Pasted text, ${countWords(text).toLocaleString('en-US')} words.${ext}`, { type: 'text/plain' })]);
        } else if (!text && e.clipboardData.files.length) {
          e.preventDefault();
          void attach([...e.clipboardData.files]);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
          e.preventDefault(); void thread.send();
        }
      }} />
    <div className="composer-actions">
      <input ref={input} type="file" hidden multiple accept=".png,.jpg,.jpeg,.webp,.gif,.avif,.bmp,.docx,.txt,.md,.csv,.json" onChange={(e) => { void attach([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <button className="icon-btn" title="Attach files" disabled={pending || draft.uploading} onClick={() => input.current?.click()}><Icon name="clip" size={19} /></button>
      <Models chat={chat} session={session} disabled={pending || streaming} />
      {streaming ? <button className="send" title="Stop" disabled={stopping} onClick={() => {
        setStopping(true);
        void api.stopTurn(chat.id).catch(report).finally(() => setStopping(false));
      }}><Icon name="stop" size={18} /></button> : <button className="send" title="Send" disabled={pending || (!draft.text.trim() && !draft.passage && !draft.attachments.length) || draft.uploading} onClick={() => void thread.send()}><Icon name="send" size={20} /></button>}
    </div>
  </div>;
}
