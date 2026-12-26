import { useRef, useState } from 'react';
import type { BrainId } from '../../core/contract';
import { api } from '../app/api';

export const steps = ['hello', 'brain', 'backup', 'fal', 'voice', 'story'] as const;
type Progress = {
  step: typeof steps[number];
  brain?: BrainId;
  backup?: boolean;
  title?: string;
  adventure?: boolean;
  root?: string;
  backupName?: string;
  remote?: string;
};

export interface Setup {
  progress: Progress;
  save(patch: Partial<Progress>): void;
  run(label: string, action: (active: () => boolean) => Promise<void>): Promise<void>;
  busy: string;
  error: string;
  finish(): Promise<void>;
}

// Preferences hold completed choices. Never checkpoint a one-time code or account credentials.
const key = 'chadgpt.setup';
function resume(): Progress {
  const value = localStorage.getItem(key);
  if (value) {
    try {
      const progress: Progress = JSON.parse(value);
      if (steps.includes(progress.step)) return progress;
    } catch { /* A damaged checkpoint doesn't affect the saved accounts. */ }
  }
  return { step: 'hello' };
}

export function useSetup(onDone: () => void): Setup {
  const [progress, setProgress] = useState(resume);
  const checkpoint = useRef(progress);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const attempt = useRef(0);

  function save(patch: Partial<Progress>) {
    const next = { ...checkpoint.current, ...patch };
    if (patch.step && patch.step !== checkpoint.current.step) {
      attempt.current++;
      setBusy('');
      setError('');
    }
    checkpoint.current = next;
    localStorage.setItem(key, JSON.stringify(next));
    setProgress(next);
  }

  async function run(label: string, action: (active: () => boolean) => Promise<void>) {
    // A skipped step's slow response must not advance the next one.
    const id = ++attempt.current;
    const active = () => attempt.current === id;
    setError('');
    setBusy(label);
    try {
      await action(active);
    } catch (e) {
      if (active()) setError(e instanceof Error ? e.message : 'That didn’t work. Please try again.');
    } finally {
      if (active()) setBusy('');
    }
  }

  async function finish() {
    await api.setPrefs({ onboarded: true });
    localStorage.removeItem(key);
    onDone();
  }

  return { progress, save, run, busy, error, finish };
}
