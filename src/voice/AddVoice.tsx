import { useEffect, useRef, useState } from 'react';
import type { Voice } from '../../core/contract';
import { api } from '../app/api';
import { stop } from './player';
import { bestWindow, decode, encodeWav, type Selection } from './wav';
import { Waveform } from './Waveform';
import './voice.css';

type Props = { onCancel: () => void; onSave: (voice: Voice) => void };

export function AddVoice({ onCancel, onSave }: Props) {
  const [samples, setSamples] = useState<Float32Array>();
  const [range, setRange] = useState<Selection>({ start: 0, end: 0 });
  const [name, setName] = useState('');
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [elapsed, setElapsed] = useState<number>();
  const [listening, setListening] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const preview = useRef<HTMLAudioElement | null>(null);
  const active = useRef(false);

  function clearPreview() {
    const audio = preview.current;
    if (!audio) return;
    audio.pause();
    URL.revokeObjectURL(audio.src);
    preview.current = null;
    setListening(false);
  }

  useEffect(() => {
    active.current = true;
    stop();
    return () => {
      active.current = false;
      window.clearInterval(timer.current);
      recorder.current?.stream.getTracks().forEach(track => track.stop());
      clearPreview();
    };
  }, []);

  async function open(file: Blob) {
    setError('');
    setBusy('Opening recording…');
    try {
      const data = await decode(file);
      if (!active.current) return;
      setRange(bestWindow(data));
      setSamples(data);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  }

  async function record() {
    setError('');
    setBusy('Waiting for the microphone…');
    let stream: MediaStream | undefined;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
      if (!active.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      const mic = recorder.current = new MediaRecorder(stream);
      const parts: Blob[] = [];
      mic.ondataavailable = e => parts.push(e.data);
      mic.onerror = () => {
        mic.ondataavailable = null;
        setError('Recording stopped. Check your microphone and try again.');
      };
      mic.onstop = () => {
        window.clearInterval(timer.current);
        mic.stream.getTracks().forEach(track => track.stop());
        recorder.current = null;
        setElapsed(undefined);
        if (active.current && mic.ondataavailable) void open(new Blob(parts, { type: mic.mimeType }));
      };
      mic.start();
      const start = performance.now();
      setElapsed(0);
      timer.current = window.setInterval(() => {
        const seconds = Math.floor((performance.now() - start) / 1000);
        setElapsed(seconds);
        if (seconds >= 60 && mic.state === 'recording') mic.stop();
      }, 250);
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      setError('Could not use the microphone. Allow access in your settings, or choose a file.');
    } finally {
      setBusy('');
    }
  }

  async function listen() {
    if (preview.current) return clearPreview();
    setError('');
    try {
      const wav = encodeWav(samples!.subarray(range.start, range.end));
      const audio = preview.current = new Audio(URL.createObjectURL(new Blob([wav], { type: 'audio/wav' })));
      audio.onended = clearPreview;
      setListening(true);
      await audio.play();
    } catch (err) {
      clearPreview();
      if ((err as Error).name !== 'AbortError') setError((err as Error).message);
    }
  }

  async function save() {
    clearPreview();
    setError('');
    setBusy('Saving voice…');
    try {
      const voice = await api.addVoice(name.trim(), encodeWav(samples!.subarray(range.start, range.end)));
      if (active.current) onSave(voice);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  }

  return <section className="voice-wizard" aria-label="Add a voice">
    <strong>Add a voice</strong>
    {!samples ? <>
      <p>Use one clear voice with no music. Aim for 15 to 30 seconds. Your clip stays on this computer.</p>
      {elapsed === undefined ? <>
        <button type="button" disabled={!!busy} onClick={record}>Record with microphone</button>
        <label>Or choose a recording<input type="file" accept="audio/*" disabled={!!busy} onChange={e => {
          const file = e.target.files?.[0];
          if (file) void open(file);
          e.target.value = '';
        }} /></label>
      </> : <>
        <p>Read this in your usual voice:</p>
        <blockquote>Hello. This is my reading voice. The quick brown fox jumps over the lazy dog. I like big ships, warm bread and yellow kites. Could you show me the way to the old lighthouse? One, two, three, four, five. Thank you for listening. Goodbye.</blockquote>
        <button type="button" onClick={() => recorder.current?.stop()}>Stop recording · {elapsed} / 60 s</button>
      </>}
    </> : <>
      <Waveform samples={samples} range={range} onChange={r => { clearPreview(); setRange(r); setError(''); }} />
      <div className="voice-row">
        <button type="button" disabled={!!busy} onClick={listen}>{listening ? 'Stop preview' : 'Preview clip'}</button>
        <button type="button" disabled={!!busy} onClick={() => {
          clearPreview(); setSamples(undefined); setConsent(false); setError('');
        }}>Start over</button>
      </div>
      <label>Voice name<input type="text" maxLength={64} value={name} onChange={e => setName(e.target.value)} /></label>
      <label className="voice-consent"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /> This is my voice or I have permission to use it.</label>
    </>}
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="voice-row">
      <button type="button" onClick={onCancel} disabled={!!busy && !!samples}>Cancel</button>
      {samples && <button type="button" className="voice-save" disabled={!!busy || !name.trim() || !consent} onClick={save}>Save voice</button>}
    </div>
  </section>;
}
