import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from '../app/api';
import { VoicePicker } from '../voice/VoicePicker';
import { getState, pause, play, resume, setSpeed, stop, subscribe, usePlayer } from '../voice/player';
import { Icon } from './Icon';
import { report } from './session';

export function read(text: string, id: string) {
  void play(text, { id }).catch(report);
}

export function PlayReply({ id, text }: { id: string; text: string }) {
  const status = useSyncExternalStore(subscribe, () => getState().id === id ? getState().status : 'idle');
  const playing = status === 'playing';
  const waiting = status === 'loading';
  return <button className="icon-btn play-reply" title={playing ? 'Pause' : waiting ? 'Stop' : status === 'paused' ? 'Resume' : 'Play reply'} onClick={() => {
    if (playing) pause();
    else if (waiting) stop();
    else if (status === 'paused') resume();
    else read(text, id);
  }}><Icon name={playing ? 'pause' : waiting ? 'stop' : 'play'} size={15} /></button>;
}

const reading = (status: string) => status === 'playing' || status === 'paused' || status === 'loading';

/** Shown in the pane the reading was started from, so Stop is where the writer is looking. */
export function ReadingBar({ book }: { book: boolean }) {
  const { id, status } = usePlayer();
  if (!reading(status) || !id || id.startsWith('book:') !== book) return null;
  return <div className="filing reading" role="status">
    <i className="pulse" />
    <span><b>{status === 'loading' ? 'Getting ready to read' : status === 'paused' ? 'Reading paused' : 'Reading aloud'}</b></span>
    {status !== 'loading' && <button onClick={() => status === 'playing' ? pause() : resume()}><Icon name={status === 'playing' ? 'pause' : 'play'} size={14} />{status === 'playing' ? 'Pause' : 'Resume'}</button>}
    <button className="stop-reading" title="Stop reading (Esc)" onClick={() => stop()}><Icon name="stop" size={14} />Stop</button>
  </div>;
}

/** The button over a highlighted passage: starts reading it, then stops it. */
export function ReadPassage({ id, text }: { id: string; text: () => string }) {
  const active = useSyncExternalStore(subscribe, () => getState().id === id && reading(getState().status));
  return <button onClick={() => active ? stop() : read(text(), id)}><Icon name={active ? 'stop' : 'voice'} size={15} />{active ? 'Stop' : 'Read aloud'}</button>;
}

export function Playback() {
  const player = usePlayer();
  const [settings, setSettings] = useState(false);
  const [auto, setAuto] = useState(false);
  useEffect(() => {
    if (settings) void api.getPrefs().then((p) => setAuto(p.autoRead), report);
  }, [settings]);
  useEffect(() => {
    if (player.status === 'error') report(new Error(player.error || 'Could not read aloud. Try another voice.'));
  }, [player.status, player.error]);
  const playing = player.status === 'playing';
  return <>
    {reading(player.status) && <div className="play-controls narrow-only">
      {player.status !== 'loading' && <button className="icon-btn" title={playing ? 'Pause' : 'Resume'} onClick={() => playing ? pause() : resume()}><Icon name={playing ? 'pause' : 'play'} size={14} /></button>}
      <button className="icon-btn" title="Stop reading" onClick={() => stop()}><Icon name="stop" size={15} /></button>
    </div>}
    <button className="icon-btn" title="Reading voice" onClick={() => setSettings(true)}><Icon name="voice" size={19} /></button>
    {settings && <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) setSettings(false); }} onKeyDown={(e) => { if (e.key === 'Escape') setSettings(false); }}>
      <div role="dialog" aria-label="Reading voice" className="modal voice-dialog">
        <div className="body">
          <div className="voice-title"><strong>Reading voice</strong><button autoFocus className="icon-btn" title="Close" onClick={() => setSettings(false)}><Icon name="close" /></button></div>
          <VoicePicker />
          <label>Speed <input type="range" min={0.75} max={2} step={0.05} value={player.speed} onChange={(e) => void setSpeed(Number(e.target.value))} /> {player.speed}×</label>
          <label><input type="checkbox" checked={auto} onChange={(e) => void api.setPrefs({ autoRead: e.target.checked }).then((p) => setAuto(p.autoRead), report)} /> Read new replies aloud</label>
        </div>
      </div>
    </div>}
  </>;
}
