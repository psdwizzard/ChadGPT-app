import { marked, type Token } from 'marked';
import { useSyncExternalStore } from 'react';
import { api } from '../app/api';

export type PlayerState = {
  id: string | null;
  status: 'idle' | 'loading' | 'playing' | 'paused' | 'error';
  speed: number;
  error?: string;
};

let state: PlayerState = { id: null, status: 'idle', speed: 1 };
let current: HTMLAudioElement | undefined;
let speedChange = 0;
const listeners = new Set<() => void>();
export const getState = () => state;
export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
export const usePlayer = () => useSyncExternalStore(subscribe, getState);

function update(patch: Partial<PlayerState>) {
  state = { ...state, ...patch };
  for (const notify of listeners) notify();
}

function plain(tokens: Token[] = []): string {
  return tokens.map(token => {
    switch (token.type) {
      case 'code': case 'html': case 'def': case 'checkbox': case 'image': return '';
      case 'br': case 'space': case 'hr': return '\n';
      case 'list': return plain(token.items);
      case 'table': return [token.header, ...token.rows].map(row =>
        row.map((cell: { tokens: Token[] }) => plain(cell.tokens)).join(', ')).join('\n');
      case 'heading': case 'paragraph': case 'list_item': case 'blockquote': return plain(token.tokens) + '\n';
      case 'link': return token.autolink && /^https?:/.test(token.href) ? '' : plain(token.tokens);
      default:
        if ('tokens' in token && token.tokens) return plain(token.tokens);
        return 'text' in token ? token.text : '';
    }
  }).join('');
}

export function spokenText(markdown: string) {
  return plain(marked.lexer(markdown.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1')))
    .replace(/\s+/g, ' ').trim();
}

// Limit both Markdown parsing before the first word and how much audio Chromium
// can buffer. Normal replies stay on one continuous streaming connection.
function* sections(text: string) {
  let start = 0;
  while (start < text.length) {
    let end = start + 16000;
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n\n', end);
      const word = text.lastIndexOf(' ', end);
      if (paragraph > start + 4000) end = paragraph + 2;
      else if (word > start) end = word + 1;
    }
    const section = spokenText(text.slice(start, end));
    if (section) yield section;
    start = end;
  }
}

function release() {
  const audio = current;
  if (!audio) return;
  current = undefined;
  audio.onended = audio.onerror = audio.onplaying = null;
  audio.pause();
  audio.removeAttribute('src');
  audio.load(); // Abort the HTTP request so the engine stops generating.
}

export function stop() {
  release();
  update({ id: null, status: 'idle', error: undefined });
}

export function pause() {
  if (!current || state.status === 'paused') return;
  current.pause();
  update({ status: 'paused' });
}

function fail(audio: HTMLAudioElement, message = 'Could not read aloud. Try another voice.') {
  if (audio !== current) return;
  release();
  update({ status: 'error', error: message });
}

export function resume() {
  if (!current || state.status !== 'paused') return;
  const audio = current;
  update({ status: 'loading' });
  if (audio.src) void audio.play().catch(() => { if (state.status !== 'paused') fail(audio); });
}

export async function play(text: string, { id, voice }: { id: string; voice?: string }) {
  release();
  const audio = current = new Audio();
  update({ id, status: 'loading', error: undefined });
  const parts = sections(text);
  const version = speedChange;
  try {
    const prefs = await api.getPrefs();
    if (current !== audio) return;
    if (version === speedChange) update({ speed: prefs.voiceSpeed });
    audio.onerror = () => fail(audio);
    audio.onplaying = () => {
      if (current === audio && !audio.paused) update({ status: 'playing' });
    };
    async function next() {
      if (current !== audio) return;
      const part = parts.next();
      if (part.done) {
        if (!audio.src) fail(audio, 'Choose some text to read.');
        else stop();
        return;
      }
      if (state.status !== 'paused') update({ status: 'loading' });
      const url = await api.speechUrl(part.value, voice ?? prefs.voice);
      if (current !== audio) return;
      audio.src = url;
      audio.defaultPlaybackRate = audio.playbackRate = state.speed;
      if (state.status !== 'paused') {
        await audio.play().catch(() => { if (state.status !== 'paused') fail(audio); });
      }
    }
    audio.onended = () => { void next().catch(err => fail(audio, err.message)); };
    await next();
  } catch (err) {
    fail(audio, err instanceof Error ? err.message : undefined);
  }
}

export async function setSpeed(value: number) {
  const speed = Math.min(2, Math.max(0.75, value));
  if (!Number.isFinite(speed)) return;
  speedChange++;
  if (current) current.defaultPlaybackRate = current.playbackRate = speed;
  update({ speed });
  try {
    await api.setPrefs({ voiceSpeed: speed });
  } catch {
    release();
    update({ status: 'error', error: 'Could not save your reading speed.' });
  }
}

export async function readingPrefs() {
  const version = speedChange;
  const prefs = await api.getPrefs();
  if (version === speedChange && !current && state.speed !== prefs.voiceSpeed) update({ speed: prefs.voiceSpeed });
  return prefs;
}

export const player = { play, pause, resume, stop, setSpeed, subscribe, getState };
