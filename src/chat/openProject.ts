// Moving between projects. Each one is a folder with its own Git history, book and chats.
import type { GitHubStory } from '../../core/contract';
import { api } from '../app/api';
import { ask } from '../app/Prompt';
import { flushEditors, useStore } from '../app/store';
import { bookPages } from './Book';
import { report, type Session } from './session';

/** False when the writer chose to stay. */
async function leave(session?: Session) {
  const busy = session?.busy() ?? [];
  if (busy.length && !confirm('Chad is still replying. Stop him and open the other project?')) return false;
  if (!useStore.getState().project) return true;
  await flushEditors();
  await Promise.all(busy.map((id) => api.stopTurn(id)));
  await api.stopFiling(); // it carries on when this project is opened again
  // A key typed while the folders change over must not be saved into the wrong one.
  useStore.getState().set({ storyLocked: true });
  return true;
}

/** `chat` is a chat to show, or 'new' to start one. */
export async function openProject(root: string, session?: Session, chat?: string) {
  try {
    if (!(await leave(session))) return;
    const info = await api.openProject(root);
    useStore.getState().set({ pendingChat: chat ?? null });
    await useStore.getState().setProject(info);
    useStore.getState().set({ app: await api.appState() });
  } catch (error) { report(error); } finally { useStore.getState().set({ storyLocked: false }); }
}

/** Open a project that is on GitHub, downloading it first if it isn't on this computer. */
export async function openFromGitHub(story: GitHubStory, session?: Session) {
  try {
    if (!(await leave(session))) return false;
    await api.openGitHubStory(story);
    const pages = bookPages(await api.binder());
    // Chapters without a single sheet: offer the reading that a pasted manuscript gets.
    const unread = story.kind === 'story' && pages.Book.length > 0 && !pages.People.length && !pages.Places.length;
    useStore.getState().set(unread ? { pendingChat: 'new', pendingDraft: 'Read my whole book, then set up the people, places and events in it.' } : { pendingChat: null });
    await useStore.getState().setProject(await api.projectInfo());
    useStore.getState().set({ app: await api.appState() });
    return true;
  } finally { useStore.getState().set({ storyLocked: false }); }
}

/** Create a private GitHub repo for the open project. A name already used on GitHub gets a number. */
export async function connectBackup(name: string) {
  const base = name.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-story';
  for (let i = 1; ; i++) {
    try {
      await api.createStoryRepo(i === 1 ? base : `${base}-${i}`);
      break;
    } catch (error) {
      if (i === 5 || !/different one/.test((error as Error).message)) throw error;
    }
  }
  useStore.getState().set({ project: await api.projectInfo() });
}

export async function newProject(session?: Session) {
  let adventure = false;
  const name = (await ask('Name your project', '', { placeholder: 'My novel', okLabel: 'Create project',
    check: { label: 'Adventure book: the reader chooses what happens next', onChange: (on) => { adventure = on; } } }))?.trim();
  if (!name) return;
  try {
    if (!(await leave(session))) return;
    const { root } = await api.createStory(name, adventure);
    useStore.getState().set({ pendingChat: 'new' });
    await useStore.getState().setProject(await api.projectInfo());
    useStore.getState().set({ app: await api.appState(), storyLocked: false });
    const { signedIn } = await api.githubStatus().catch(() => ({ signedIn: false }));
    if (!signedIn || useStore.getState().project?.root !== root) return;
    await connectBackup(name); // AutoBackup sees the new address and sends the first copy
    useStore.getState().toast('Project created, with a private backup on GitHub.', 'success');
  } catch (error) { report(error); } finally { useStore.getState().set({ storyLocked: false }); }
}
