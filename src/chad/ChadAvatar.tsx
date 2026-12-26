import { useEffect, useRef, useState } from 'react';

export type ChadMood = 'idle' | 'talking' | 'thinking' | 'flexing' | 'celebrating';
type Clip = { src: string; frames: number; cols: number };
type Manifest = { fps: number; size: number; still: string; clips: Partial<Record<ChadMood, Clip>> };

let loading: Promise<Manifest | null> | undefined;
function loadManifest() {
  // All visible replies share this request. A later mount can retry if the art wasn't built yet.
  return loading ??= fetch('/chad/manifest.json').then(async response => {
    if (!response.ok) return null;
    const data: Manifest = await response.json();
    return data?.still && data.clips ? data : null;
  }).catch(() => null).then(data => {
    if (!data) loading = undefined;
    return data;
  });
}

function asset(src: string) {
  return src.startsWith('/') ? src : `/chad/${src}`;
}

export function ChadAvatar({ mood, size }: { mood: ChadMood; size: number }) {
  const sprite = useRef<HTMLSpanElement>(null);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  useEffect(() => {
    let active = true;
    void loadManifest().then(data => { if (active) setManifest(data); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const el = sprite.current;
    const clip = manifest?.clips[mood];
    if (!el || !manifest || !clip || clip.frames < 1 || clip.cols < 1 || !(manifest.fps > 0)) return;
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const { frames, cols, src } = clip;
    let animation: Animation | undefined;
    const sheet = new Image();
    const play = () => {
      animation?.cancel();
      el.style.backgroundImage = `url("${asset(manifest.still)}")`;
      el.style.backgroundSize = '100% 100%';
      if (motion.matches) return;
      if (!sheet.src) {
        sheet.src = asset(src);
        return;
      }
      if (!sheet.naturalWidth) return;
      el.style.backgroundImage = `url("${sheet.src}")`;
      el.style.backgroundSize = `${cols * size}px auto`;
      // Explicit offsets keep an incomplete last row from showing blank frames.
      const keys = Array.from({ length: frames + 1 }, (_, i) => {
        const frame = i % frames;
        return {
          backgroundPosition: `${-(frame % cols) * size}px ${-Math.floor(frame / cols) * size}px`,
          easing: 'steps(1, end)',
        };
      });
      animation = el.animate(keys, { duration: 1000 * frames / manifest.fps, iterations: Infinity });
    };
    sheet.onload = play;
    play();
    motion.addEventListener('change', play);
    return () => {
      motion.removeEventListener('change', play);
      sheet.onload = null;
      animation?.cancel();
      el.style.backgroundImage = `url("${asset(manifest.still)}")`;
      el.style.backgroundSize = '100% 100%';
    };
  }, [manifest, mood, size]);

  return <span aria-hidden="true" className="chad-avatar" style={{ display: 'inline-block', flexShrink: 0, width: size, height: size }}>
    {manifest && <span ref={sprite} style={{ display: 'block', width: '100%', height: '100%', backgroundRepeat: 'no-repeat',
      backgroundImage: `url("${asset(manifest.still)}")`, backgroundSize: '100% 100%',
    }} />}
  </span>;
}
