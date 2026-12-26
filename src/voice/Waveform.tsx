import { useMemo } from 'react';
import { bars, MAX, MIN, RATE, type Selection } from './wav';

export function Waveform({ samples, range, onChange }: {
  samples: Float32Array; range: Selection; onChange: (selection: Selection) => void;
}) {
  const levels = useMemo(() => bars(samples), [samples]);
  const { start, end } = range;
  const pct = (n: number) => `${100 * n / samples.length}%`;
  const seconds = (n: number) => `${(n / RATE).toFixed(1)} s`;
  function move(edge: keyof Selection, value: number) {
    const point = Math.round(value);
    if (edge === 'start') {
      const left = Math.max(0, Math.min(end - MIN, point));
      onChange({ start: left, end: Math.min(end, left + MAX) });
    } else {
      const right = Math.min(samples.length, Math.max(start + MIN, point));
      onChange({ start: Math.max(start, right - MAX), end: right });
    }
  }
  return <div className="voice-trim">
    <div className="voice-row"><span>Drag the ends to trim</span><strong>{seconds(end - start)}</strong></div>
    <div className="voice-wave">
      {levels.map((level, i) => <i key={i} style={{ height: `${level * 100}%` }} />)}
      <div className="voice-range" style={{ left: pct(start), width: pct(end - start) }} />
      {(['start', 'end'] as const).map(edge => <button key={edge} type="button" role="slider"
        className="voice-handle" style={{ left: pct(range[edge]) }} aria-label={edge === 'start' ? 'Clip start' : 'Clip end'}
        aria-valuemin={edge === 'start' ? 0 : (start + MIN) / RATE}
        aria-valuemax={edge === 'start' ? (end - MIN) / RATE : samples.length / RATE}
        aria-valuenow={range[edge] / RATE} aria-valuetext={seconds(range[edge])}
        onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={e => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
          const box = e.currentTarget.parentElement!.getBoundingClientRect();
          move(edge, samples.length * (e.clientX - box.left) / box.width);
        }}
        onKeyDown={e => {
          const step = (e.shiftKey ? 5 : 0.1) * RATE;
          if (e.key === 'Home') move(edge, 0);
          else if (e.key === 'End') move(edge, samples.length);
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') move(edge, range[edge] - step);
          else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') move(edge, range[edge] + step);
          else return;
          e.preventDefault();
        }} />)}
    </div>
    <div className="voice-row"><span>From {seconds(start)}</span><span>To {seconds(end)}</span></div>
  </div>;
}
