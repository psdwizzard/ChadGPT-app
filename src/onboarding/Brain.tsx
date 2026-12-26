import { useEffect, useState } from 'react';
import type { BrainId, ChadEvent } from '../../core/contract';
import { api } from '../app/api';
import type { Setup } from './progress';

const names = { chatgpt: 'ChatGPT', claude: 'Claude' };

export function Brain({ progress, run, save, busy }: Setup) {
  const [install, setInstall] = useState<Extract<ChadEvent, { type: 'install' }>>();
  const [signingIn, setSigningIn] = useState(false);
  useEffect(() => window.gitscribe?.onChadEvent(event => {
    if (event.type === 'install' && event.target === progress.brain) setInstall(event);
  }), [progress.brain]);

  function choose(id: BrainId) {
    save({ brain: id });
    setInstall(undefined);
    void run(`Getting ${names[id]} ready…`, async active => {
      // The installer also checks an existing copy. A broken second provider must not block this one.
      let status = await api.installBrain(id);
      if (!status.signedIn) {
        setSigningIn(true);
        try { status = await api.signInBrain(id); }
        finally { setSigningIn(false); }
      }
      if (!active()) return;
      if (!status.signedIn) throw new Error(`Sign in to ${names[id]} to continue.`);
      await api.setPrefs({ brain: id, model: undefined });
      save({ step: 'backup' });
    });
  }

  return <>
    <p>Choose the account you use for writing. We’ll install what you need, then open sign-in in your browser.</p>
    <div className="setup-choices">
      {(['chatgpt', 'claude'] as const).map(id => <button key={id} className="setup-choice" disabled={!!busy} onClick={() => choose(id)}>
        <span>{progress.brain === id && !busy ? 'Continue with' : 'Use'} {names[id]}</span>
        <small>{id === 'chatgpt' ? 'Uses Codex' : 'Uses Claude Code'}</small>
      </button>)}
    </div>
    {busy && <div role="status" className="setup-status">
      {signingIn ? <>
        Finish signing in to {names[progress.brain!]} in your browser, then come back here.
        <button className="setup-link" onClick={() => void run('Cancelling…', async () => {
          await api.cancelSignIn(progress.brain!);
          setSigningIn(false);
        })}>Cancel sign-in</button>
      </> : <>{install?.label ?? busy}<progress max={1} value={install?.progress} /></>}
    </div>}
  </>;
}
