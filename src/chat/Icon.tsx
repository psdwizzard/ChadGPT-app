const shapes = {
  panel: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM9 4v16',
  pen: 'M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M17 4l3 3M9 15l1-4 8-8a2.1 2.1 0 0 1 3 3l-8 8Z',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15 15l6 6',
  more: 'M5 12h.5M12 12h.5M19 12h.5',
  plus: 'M5 12h14M12 5v14', close: 'M6 6l12 12M18 6 6 18',
  left: 'm14 6-6 6 6 6', right: 'm10 6 6 6-6 6', down: 'm6 9 6 6 6-6',
  send: 'M12 20V4M5 11l7-7 7 7',
  book: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  moon: 'M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  studio: 'M3 4h7v7H3zM14 4h7v7h-7zM3 15h7v5H3zM14 15h7v5h-7z',
  play: 'M7 4v16l13-8Z', pause: 'M8 5v14M16 5v14', stop: 'M6 6h12v12H6z',
  clip: 'm8 12 7-7a4 4 0 0 1 6 6l-9 9a6 6 0 0 1-8-9l9-9M17 9l-8 8a2 2 0 0 1-3-3l5-5',
  voice: 'M3 10v4M7.5 6v12M12 3v18M16.5 7v10M21 10v4',
  archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
  folder: 'M3 6a1 1 0 0 1 1-1h5l2 2.5h9a1 1 0 0 1 1 1V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z',
  folderOpen: 'M3 19V6a1 1 0 0 1 1-1h5l2 2.5h8a1 1 0 0 1 1 1V11M3 19l3-8h16l-3 8a1.5 1.5 0 0 1-1.4 1H4a1 1 0 0 1-1-1Z',
  folderNew: 'M12 20H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5l2 2.5h9a1 1 0 0 1 1 1V12M18 15v6M15 18h6',
  map: 'M12 9V5M12 9c0 4-6 2-6 6M12 9c0 4 6 2 6 6M12 5a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM6 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM18 20a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  cloud: 'M7 19a4.5 4.5 0 0 1-.6-9A6 6 0 0 1 18 9.6 4.8 4.8 0 0 1 17.2 19Z',
  link: 'M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4L12 5.6M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4L12 18.4',
  share: 'M12 15V3M8 7l4-4 4 4M5 12v8h14v-8',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 8 0 0 1 16 0',
  check: 'm4 12 5 5L20 6', undo: 'M8 5 3 10l5 5M3 10h12a6 6 0 0 1 6 6v3',
};

export function Icon({ name, size = 17 }: { name: keyof typeof shapes; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill={name === 'stop' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={name === 'more' || name === 'pause' ? 3 : 1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={shapes[name]} /></svg>;
}
