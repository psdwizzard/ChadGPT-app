import { useEffect, useRef, useState } from 'react';
import { api } from '../app/api';
import { ChadAvatar, type ChadMood } from '../chad/ChadAvatar';
import { VoicePicker } from '../voice/VoicePicker';
import { play, stop, usePlayer } from '../voice/player';
import { Brain } from './Brain';
import { Backup, Media } from './Connections';
import { FirstStory } from './FirstStory';
import { steps, useSetup, type Setup } from './progress';
import '../styles/onboarding.css';

const copy = {
  hello: { title: 'I’m Chad.', mood: 'flexing', line: '' },
  brain: { title: 'Pick a brain', mood: 'thinking', line: 'I tried doing this part with my arms.' },
  backup: { title: 'Back up your story', mood: 'idle', line: 'I lost a whole chapter once. Left it on the bus.' },
  fal: { title: 'Add pictures and sound', mood: 'talking', line: 'I can model for the cover. I brought both shirts.' },
  voice: { title: 'Hear it out loud', mood: 'talking', line: 'I’ll read. You stretch.' },
  story: { title: 'Name your first story', mood: 'celebrating', line: 'One page. Three sets. Rest between paragraphs.' },
} as const;

function Voice({ save }: Setup) {
  const [picker, setPicker] = useState(false);
  const player = usePlayer();
  const preview = player.id === 'setup-bray';
  const playing = preview && (player.status === 'playing' || player.status === 'loading');
  useEffect(() => () => stop(), []);
  return <>
    <p>Bray is the starting voice. Listen to a sample or choose another voice. Reading runs on this computer.</p>
    <div className="setup-actions">
      {!picker && <button className="setup-secondary" onClick={() => playing ? stop() : void play(
        'Chapter one. It was a dark and stormy night. Perfect. The gym would be empty.', { id: 'setup-bray', voice: 'bray' },
      )}>{playing ? 'Stop sample' : 'Hear Bray'}</button>}
      <button className="setup-link" aria-expanded={picker} onClick={() => { stop(); setPicker(!picker); }}>
        {picker ? 'Hide voices' : 'Pick or add a voice'}
      </button>
    </div>
    {preview && player.status === 'loading' && <p role="status">Warming up Bray…</p>}
    {preview && player.error && <p role="alert">{player.error}</p>}
    {picker && <div className="setup-voices"><VoicePicker /></div>}
    <div className="setup-actions">
      <button className="setup-primary" onClick={() => save({ step: 'story' })}>{picker ? 'Use selected voice' : 'Continue to story'}</button>
    </div>
  </>;
}

export function Onboarding({ onDone }: { onDone: () => void }) {
  const setup = useSetup(onDone);
  const { progress, save, busy, error } = setup;
  const { step } = progress;
  const index = steps.indexOf(step);
  const { title, line, mood } = copy[step];
  const heading = useRef<HTMLHeadingElement>(null);
  const [resuming, setResuming] = useState(index > 1);
  useEffect(() => {
    if (!resuming) return;
    let active = true;
    void api.brainStatus().then(brains => brains.some(b => b.id === progress.brain && b.installed && b.signedIn), () => false)
      .then(ready => {
        if (!active) return;
        if (!ready) save({ step: 'brain' });
        setResuming(false);
      });
    return () => { active = false; };
  }, [resuming]);
  useEffect(() => { heading.current?.focus(); }, [step, resuming]);

  const pose: ChadMood = busy ? 'thinking' : error ? 'idle' : mood;
  return <main className="setup">
    <header className="setup-header">
      <strong>ChadGPT</strong>
      <div className="setup-track" aria-label={`Step ${index + 1} of ${steps.length}`}>
        {steps.map((s, i) => <span key={s} data-lit={i <= index} />)}
      </div>
    </header>
    <section className="setup-stage" aria-labelledby="setup-title">
      <aside className="setup-coach">
        <ChadAvatar mood={pose} size={300} />
        {line && <blockquote>{line}</blockquote>}
      </aside>
      <div className="setup-page" key={step}>
        <span className="setup-kicker">{index === 0 ? 'Your writing coach' : `Step ${index + 1} of ${steps.length} · ${step === 'brain' ? 'Required' : 'Optional'}`}</span>
        <h1 id="setup-title" ref={heading} tabIndex={-1}>{title}</h1>
        {resuming ? <p role="status">Checking your sign-in…</p> : <>
          {step === 'hello' && <>
            <div className="setup-opening">
              <p>I signed up to be a coach. I assumed workout coach. Look at me.</p>
              <p>Apparently it’s writing.</p>
              <p>How different can it be? Let’s lift those fingers.</p>
            </div>
            <button className="setup-primary" onClick={() => save({ step: 'brain' })}>Choose a brain</button>
          </>}
          {step === 'brain' && <Brain {...setup} />}
          {step === 'backup' && <Backup {...setup} />}
          {step === 'fal' && <Media {...setup} />}
          {step === 'voice' && <Voice {...setup} />}
          {step === 'story' && <FirstStory {...setup} />}
          {busy && step !== 'brain' && <p role="status" className="setup-status">{busy}</p>}
          {error && <p role="alert">{error}</p>}
          {index > 0 && step !== 'backup' && !busy && !progress.root && <button className="setup-link setup-back" onClick={() => save({ step: steps[index - 1] })}>Back</button>}
        </>}
      </div>
    </section>
  </main>;
}
