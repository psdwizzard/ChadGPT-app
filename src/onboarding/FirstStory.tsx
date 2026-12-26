import { api } from '../app/api';
import type { Setup } from './progress';

export function FirstStory({ progress, run, save, busy, finish }: Setup) {
  const { root, title = '', adventure = false, backup, remote } = progress;
  const backupName = progress.backupName ?? (title.trim().replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'my-story');

  function create() {
    void run(root ? 'Backing up your story…' : 'Creating your story…', async () => {
      if (!root) {
        const story = await api.createStory(title.trim(), adventure);
        // Checkpoint each side effect so a retry never makes a second book or backup.
        save({ root: story.root });
      } else {
        const story = await api.openProject(root);
        if (story.remote !== remote) throw new Error('The backup location changed. Open the story to check it.');
      }
      if (backup) {
        if (!remote) {
          const repo = await api.createStoryRepo(backupName);
          save({ remote: repo.url });
        }
        const result = await api.sync();
        if (!result.ok) throw new Error('Your story is safe on this computer. GitHub couldn’t back it up. Try again or open it now.');
      }
      await finish();
    });
  }

  return <form onSubmit={event => { event.preventDefault(); create(); }}>
    <p>{root ? 'Your story is saved in Documents → ChadGPT.' : 'We’ll save it in Documents → ChadGPT. You can change the title later.'}</p>
    <label className="setup-field">Story title
      <input value={title} disabled={!!root || !!busy} maxLength={100} required placeholder="Working title"
        onChange={event => save({ title: event.target.value })} />
    </label>
    <label className="setup-check"><input type="checkbox" checked={adventure} disabled={!!root || !!busy} onChange={event => save({ adventure: event.target.checked })} />Adventure book: the reader chooses what happens next</label>
    {backup && <label className="setup-field">Private backup name on GitHub
      <input value={backupName} disabled={!!remote || !!busy} maxLength={100} required onChange={event => save({ backupName: event.target.value })} />
    </label>}
    <div className="setup-actions">
      <button className="setup-primary" disabled={!!busy || !title.trim() || (backup && !backupName.trim())}>
        {root ? (backup ? 'Retry backup' : 'Open story') : backup ? 'Create and back up' : 'Create story'}
      </button>
      <button className="setup-link" type="button" disabled={!!busy} onClick={() => void run('Finishing…', finish)}>
        {root ? 'Open story now' : 'Skip for now'}
      </button>
    </div>
  </form>;
}
