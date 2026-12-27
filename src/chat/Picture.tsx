// The main picture of a person, place or object, at the top of its page.
import { useEffect, useMemo, useState } from 'react';
import { pictureField } from '../../core/doctypes';
import type { Doc } from '../../core/types';
import { api } from '../app/api';
import { dirname, relative, toDisplaySrc } from '../app/paths';
import { useStore } from '../app/store';
import { IMAGE_TYPES } from '../app/useMarkdownEditor';
import { bookPages } from './Book';
import { Icon } from './Icon';
import { report } from './session';

export function Picture({ doc, locked }: { doc: Doc; locked: boolean }) {
  const field = pictureField(doc.meta.type);
  const link = field && typeof doc.meta[field] === 'string' ? doc.meta[field] : '';
  const [missing, setMissing] = useState(false);
  useEffect(() => setMissing(false), [link]);
  if (!field) return null;

  async function use(choose: () => Promise<{ link: string } | undefined>) {
    try {
      const image = await choose();
      // The writer may have opened another page while choosing.
      if (image && useStore.getState().doc?.meta.id === doc.meta.id) useStore.getState().setMeta({ [field!]: image.link });
    } catch (error) { report(error); }
  }
  const pick = () => void use(async () => (await api.pickImages(doc.path))[0]);
  const shown = link && !missing;
  if (!shown && locked) return null;
  return <div className="sheet-picture" onDragOver={(e) => e.preventDefault()} onDrop={(e) => {
    const file = [...e.dataTransfer.files].find((f) => IMAGE_TYPES.test(f.type));
    if (!file || locked) return;
    e.preventDefault();
    void use(async () => api.importImage(doc.path, new Uint8Array(await file.arrayBuffer()), file.name));
  }}>
    {shown ? <>
      <img src={toDisplaySrc(doc.path, link)} alt={doc.meta.title} onError={() => setMissing(true)} />
      {!locked && <><button onClick={pick}>Change picture</button><button onClick={() => useStore.getState().setMeta({ [field]: undefined })}>Remove</button></>}
    </> : <button className="add" onClick={pick}><Icon name="plus" size={15} />Add a picture</button>}
  </div>;
}

/** Puts a picture Chad made on a person's or place's page. */
export function PictureFor({ image, onDone }: { image: string; onDone: () => void }) {
  const binder = useStore((s) => s.binder);
  const sheets = useMemo(() => Object.values(bookPages(binder)).flat().filter((p) => pictureField(p.type)), [binder]);
  if (!sheets.length) return null;
  return <select className="picture-for" aria-label="Use as the picture for" value="" onChange={async (e) => {
    const path = e.target.value;
    const { select } = useStore.getState();
    await select(path, 'doc');
    const { doc, storyLocked, setMeta, toast } = useStore.getState();
    if (doc?.path !== path || storyLocked) return;
    if (doc.meta.status === 'Locked') return toast('This page is locked. Unlock it in Studio to change it.');
    setMeta({ [pictureField(doc.meta.type)!]: encodeURI(relative(dirname(path), image)) });
    onDone();
  }}>
    <option value="" disabled>Use as picture for…</option>
    {sheets.map((p) => <option key={p.path} value={p.path}>{p.title}</option>)}
  </select>;
}
