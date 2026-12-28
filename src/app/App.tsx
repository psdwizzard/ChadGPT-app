import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from './api';
import { holdTyping } from './holdTyping';
import { flushEditors, holdStory, reloadStory, useStore } from './store';
import { Welcome } from './Welcome';
import { TopBar } from './TopBar';
import { Binder } from './Binder';
import { EditorPane } from './Editor';
import { Inspector } from './Inspector';
import { FolderView } from './FolderView';
import { Settings } from './Settings';
import { StatusBar } from './StatusBar';
import { PromptDialog } from './Prompt';
import { WikiSuggest } from './WikiSuggest';
import { Board } from './Boards';
import { Onboarding } from '../onboarding/Onboarding';
import { ChatWorkspace, Library, Work } from '../chat/ChatWorkspace';
import '../styles/chat.css';

// Exposed for end-to-end tests and debugging from DevTools.
(globalThis as unknown as { __gitscribe: typeof useStore }).__gitscribe = useStore;

export default function App() {
  const project = useStore((s) => s.project);
  const studio = useStore((s) => s.studio);
  const settingsOpen = useStore((s) => s.settingsOpen);
  const [stage, setStage] = useState<'loading' | 'setup' | 'ready' | 'error'>('loading');

  async function start() {
    setStage('loading');
    try {
      const prefs = await api.getPrefs();
      if (!prefs.onboarded) {
        document.documentElement.dataset.theme = (await api.appState()).theme;
        setStage('setup');
        return;
      }
      await useStore.getState().boot();
      setStage('ready');
    } catch {
      setStage('error');
    }
  }

  useEffect(() => {
    void start();
    const bridge = window.gitscribe;
    bridge?.onFlushRequest?.(flushEditors);
    // Unlock can arrive before the asynchronous read-back finishes.
    let reloading = Promise.resolve();
    const offEvent = bridge?.onChadEvent((event) => {
      if (event.type !== 'story-changed') return;
      reloading = reloading.then(() => reloadStory(event.paths)).catch(() => {
        useStore.getState().toast('Could not reload your story. Reopen it before you edit.', 'error');
      });
    });
    let resumeTyping: (() => void) | undefined;
    const offLock = bridge?.onStoryLock(async (locked) => {
      if (locked) {
        resumeTyping = holdTyping();
        flushSync(() => holdStory('write', true));
        await flushEditors();
      } else {
        await reloading;
        flushSync(() => holdStory('write', false));
        resumeTyping?.();
        resumeTyping = undefined;
      }
    });
    const onBlur = () => {
      void useStore.getState().flush().then(() => window.gitscribe?.blur());
    };
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const s = useStore.getState();
      if (s.studio && mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        const el = document.getElementById('project-search') as HTMLInputElement | null;
        el?.focus();
        el?.select();
      } else if (mod && e.key === 's') {
        e.preventDefault();
        void flushEditors().catch((e) => s.toast(e.message, 'error'));
      } else if (s.studio && mod && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        s.set({ focusMode: !s.focusMode });
      } else if (e.key === 'Escape' && s.focusMode) {
        s.set({ focusMode: false });
      } else if (s.studio && mod && e.altKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        s.set({ inspectorOpen: !s.inspectorOpen });
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKey);
    const t = setInterval(() => void useStore.getState().refreshSync(), 30_000);
    return () => {
      offEvent?.();
      offLock?.();
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey);
      clearInterval(t);
    };
  }, []);

  return (
    <>
      {stage === 'error' && <div className="empty"><p>ChadGPT couldn’t start. <button className="btn" onClick={start}>Try again</button></p></div>}
      {stage === 'setup' && <Onboarding onDone={start} />}
      {stage === 'ready' && (project ? <ChatWorkspace key={project.root}>{studio && <Workspace />}</ChatWorkspace> : studio ? <Welcome /> : <Library />)}
      {stage === 'ready' && <Work />}
      <AutoBackup />
      {settingsOpen && <Settings />}
      <PromptDialog />
      <WikiSuggest />
      <Toasts />
    </>
  );
}

const BACKUP_MS = 5 * 60_000;

/** Backs up (and picks up edits from the writer's other computer) without being asked. */
function AutoBackup() {
  // Pull-request projects publish for review, so those only go out when the writer says so.
  const story = useStore((s) => s.project?.remote && !s.project.target.pullRequest ? s.project.root : null);
  useEffect(() => {
    if (!story) return;
    const backUp = () => void useStore.getState().runSync(true);
    backUp();
    const timer = setInterval(backUp, BACKUP_MS);
    return () => clearInterval(timer);
  }, [story]);
  return null;
}

function Workspace() {
  const locked = useStore((s) => s.storyLocked);
  const revision = useStore((s) => s.storyRevision);
  const selected = useStore((s) => s.selected);
  const view = useStore((s) => s.view);
  const focus = useStore((s) => s.focusMode);
  const inspectorOpen = useStore((s) => s.inspectorOpen);
  const board = useStore((s) => s.board);
  const showFolder = selected?.kind === 'folder' && view !== 'editor';
  const cls = focus ? 'workspace focus' : inspectorOpen && selected?.kind === 'doc' ? 'workspace' : 'workspace no-inspector';
  return (
    <div className="shell" inert={locked}>
      <TopBar />
      <div className={cls}>
        {!focus && <Binder />}
        {board ? <Board /> : showFolder ? <FolderView key={revision} /> : <EditorPane />}
        {!focus && inspectorOpen && selected?.kind === 'doc' && <Inspector />}
      </div>
      <StatusBar />
    </div>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}
