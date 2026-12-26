// Adapted from Sunlit's wav.js and voice-wizard.js (MIT, voice-engine/LICENSE).
export const RATE = 24000;
export const MIN = 3 * RATE;
export const MAX = 30 * RATE;
export type Selection = { start: number; end: number };

export async function decode(file: Blob) {
  if (file.size > 25 * 1024 * 1024) throw new Error('Pick a recording under 25 MB.');
  // Decode at the model rate so the trim, preview and saved WAV agree exactly.
  const ctx = new OfflineAudioContext(1, 1, RATE);
  const buffer = await ctx.decodeAudioData(await file.arrayBuffer()).catch(() => {
    throw new Error('Could not read that recording. Try a WAV or MP3 file.');
  });
  if (buffer.length < MIN) throw new Error('Use at least 3 seconds of speech.');
  const mono = buffer.getChannelData(0);
  if (buffer.numberOfChannels > 1) {
    for (let c = 1; c < buffer.numberOfChannels; c++) {
      const channel = buffer.getChannelData(c);
      for (let i = 0; i < mono.length; i++) mono[i] += channel[i];
    }
    for (let i = 0; i < mono.length; i++) mono[i] /= buffer.numberOfChannels;
  }
  return mono;
}

function rms(samples: Float32Array, count: number) {
  const values = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const from = Math.floor(i * samples.length / count);
    const to = Math.floor((i + 1) * samples.length / count);
    let sum = 0;
    for (let j = from; j < to; j++) sum += samples[j] ** 2;
    values[i] = Math.sqrt(sum / (to - from));
  }
  return values;
}

export function bars(samples: Float32Array) {
  const levels = rms(samples, 120);
  const peak = Math.max(...levels) || 1;
  return Array.from(levels, n => Math.max(0.06, n / peak));
}

// Sunlit's densest speech window: estimate noise from the quietest tenth of
// 50 ms frames and close gaps shorter than a quarter of a second.
export function bestWindow(samples: Float32Array): Selection {
  if (samples.length <= MAX) return { start: 0, end: samples.length };
  const frame = RATE / 20;
  const levels = rms(samples.subarray(0, samples.length - samples.length % frame), Math.floor(samples.length / frame));
  const sorted = levels.slice().sort();
  const threshold = Math.max(0.006, sorted[Math.floor(sorted.length / 10)] * 2.5, sorted[Math.floor(sorted.length * 0.95)] * 0.08);
  const mask = new Uint8Array(levels.length);
  let last = -10;
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] <= threshold) continue;
    mask.fill(1, i - last <= 5 ? last + 1 : i, i + 1);
    last = i;
  }
  const width = MAX / frame;
  let sum = 0, best = 0, start = 0;
  for (let i = 0; i < mask.length; i++) {
    sum += mask[i] - (i >= width ? mask[i - width] : 0);
    if (sum > best) {
      best = sum;
      start = Math.max(0, i + 1 - width) * frame;
    }
  }
  return { start, end: start + MAX };
}

export function encodeWav(samples: Float32Array) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i);
  };
  tag(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true); view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, samples.length * 2, true);
  let peak = 0;
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak < 0.004) throw new Error('That part is too quiet. Try a different part.');
  const gain = Math.min(20, 0.9 / peak);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + 2 * i, samples[i] * gain * 32767, true);
  return bytes;
}
