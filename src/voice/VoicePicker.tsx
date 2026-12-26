import { useEffect, useState } from 'react';
import type { Voice } from '../../core/contract';
import { api } from '../app/api';
import { AddVoice } from './AddVoice';
import { getState, play, readingPrefs, stop, usePlayer } from './player';
import './voice.css';

const previewId = 'voice-preview';

export function VoicePicker() {
  const [voices, setVoices] = useState<Voice[]>([]);
  const [selected, setSelected] = useState('bray');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const player = usePlayer();
  const preview = player.id === previewId && player.status !== 'error';
  const voice = voices.find(v => v.id === selected);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError('');
    void Promise.all([api.listVoices(), readingPrefs()]).then(([list, prefs]) => {
      if (!live) return;
      setVoices(list);
      setSelected(list.some(v => v.id === prefs.voice) ? prefs.voice : 'bray');
    }, err => { if (live) setError(err.message); }).finally(() => { if (live) setBusy(false); });
    return () => {
      live = false;
      if (getState().id === previewId) stop();
    };
  }, [retry]);

  async function choose(id: string, hear = false) {
    setBusy(true);
    setError('');
    if (preview) stop();
    try {
      await api.setPrefs({ voice: id });
      setSelected(id);
      if (hear) void play('Hi! This is how I sound when I read to you.', { id: previewId, voice: id });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!voice || !confirm(`Remove ${voice.name} and its recording from this computer?`)) return;
    stop();
    setBusy(true);
    setError('');
    try {
      await api.removeVoice(selected);
      setVoices(voices.filter(v => v.id !== selected));
      setSelected('bray');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (adding) return <AddVoice onCancel={() => setAdding(false)} onSave={saved => {
    setVoices([...voices, saved]);
    setAdding(false);
    void choose(saved.id, true);
  }} />;
  return <div className="voice-picker">
    {voice && <>
      <div className="voice-row">
        <select aria-label="Reading voice" value={selected} disabled={busy} onChange={e => void choose(e.target.value)}>
          {voices.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => preview ? stop() : void play(
          'I signed up to be a coach. Apparently it’s writing. Let’s lift those fingers!', { id: previewId, voice: selected },
        )}>{preview ? 'Stop' : `Hear ${voice.name}`}</button>
      </div>
      <div className="voice-row">
        <button type="button" disabled={busy} onClick={() => setAdding(true)}>Add a voice</button>
        {!voice.builtIn && <button type="button" disabled={busy} onClick={remove}>Remove voice</button>}
      </div>
    </>}
    {busy && !voice && <p role="status">Opening voices…</p>}
    {preview && player.status === 'loading' && <p role="status">Getting ready to read…</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setRetry(r => r + 1)}>Try again</button></p>}
    {player.id === previewId && player.error && <p role="alert">{player.error}</p>}
  </div>;
}
