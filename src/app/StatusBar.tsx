import { useMemo } from 'react';
import { api } from './api';
import { useStore } from './store';
import { ask } from './Prompt';
import { countWords } from '../../core/doc';

export function StatusBar() {
  const doc = useStore((s) => s.doc);
  const dirty = useStore((s) => s.dirty);
  const saving = useStore((s) => s.saving);
  const project = useStore((s) => s.project);
  const sync = useStore((s) => s.sync);
  const remote = project?.remote?.replace(/^https:\/\/(www\.)?github\.com\//, '').replace(/\.git$/, '');
  const target = project?.target;
  const destination = remote && target ? `${remote} · ${target.branch}${target.folder ? ` · ${target.folder}` : ''}` : 'Not connected to GitHub';
  const words = useMemo(() => (doc ? countWords(doc.body) : 0), [doc]);
  const chars = doc?.body.length ?? 0;
  const session = useStore((s) => s.sessionWords);
  const sessionTarget = useStore((s) => s.project?.settings.targets?.session ?? 0);
  const pct = sessionTarget ? Math.min(100, Math.round((Math.max(0, session) / sessionTarget) * 100)) : 0;
  return (
    <div className="statusbar">
      <span>{doc ? `${words.toLocaleString()} words · ${chars.toLocaleString()} characters` : ''}</span>
      <button
        className="session"
        title="Words written this session. Click to set a session goal."
        onClick={async () => {
          const v = await ask('Session goal in words (leave empty for none)', sessionTarget ? String(sessionTarget) : '', { placeholder: 'e.g. 500' });
          if (v === null) return;
          const n = Math.max(0, parseInt(v, 10) || 0);
          const st = useStore.getState();
          void st.saveSettings({ targets: { ...(st.project?.settings.targets ?? {}), session: n || undefined } });
        }}
      >
        Session: {Math.max(0, session).toLocaleString()}
        {sessionTarget ? (
          <>
            {' '}/ {sessionTarget.toLocaleString()}
            <span className="target-badge" style={{ marginLeft: 0 }}>
              <span className="bar">
                <span style={{ width: `${pct}%` }} className={pct >= 100 ? 'done' : ''} />
              </span>
            </span>
          </>
        ) : (
          ' words'
        )}
      </button>
      <span className="grow" />
      <span>{saving ? 'Saving…' : dirty ? 'Unsaved' : doc ? 'Saved' : ''}</span>
      {sync.state === 'review' && (
        <span>
          <a href={sync.url} onClick={(e) => (e.preventDefault(), void api.openExternal(sync.url))}>View pull request</a>
          {(dirty || sync.dirty) && ' · Unsynced edits'}
        </span>
      )}
      <span className="destination" title={`${destination}\n${project?.root}`}>{destination}</span>
    </div>
  );
}
