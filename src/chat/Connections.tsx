// Who a person loves, who is on their side, and how else they are tied to others. Kept by name on
// their page. What others say about this person shows here too, so each tie is only entered once.
import { useMemo } from 'react';
import { pictureField } from '../../core/doctypes';
import { parseRelationship } from '../../core/links';
import type { Doc } from '../../core/types';
import { toDisplaySrc } from '../app/paths';
import { useStore } from '../app/store';
import { useDocsByPath } from '../app/useProjectDocs';
import { Icon } from './Icon';

type Field = 'love_interests' | 'allies' | 'relationships';
const key = (name: string) => name.trim().toLowerCase();
const entries = (doc: Pick<Doc, 'meta'>, field: Field) => (Array.isArray(doc.meta[field]) ? doc.meta[field].map(String) : [])
  .map((entry) => ({ entry, ...parseRelationship(entry) }));

export function Connections({ doc, locked }: { doc: Doc; locked: boolean }) {
  const byPath = useDocsByPath();
  const sheets = useMemo(() => [...byPath.values()].filter((d) => d.meta.type === 'character' || d.meta.type === 'faction')
    .sort((a, b) => a.meta.title.localeCompare(b.meta.title)), [byPath]);
  const byName = useMemo(() => new Map(sheets.map((d) => [key(d.meta.title), d])), [sheets]);
  const me = key(doc.meta.title);
  const pointHere = (field: Field) => sheets.filter((d) => d.meta.id !== doc.meta.id && entries(d, field).some((e) => key(e.name) === me));
  const { setMeta, select } = useStore.getState();

  function person(name: string, title?: string, remove?: () => void) {
    const sheet = byName.get(key(name));
    const picture = sheet?.meta[pictureField(sheet.meta.type) ?? ''];
    return <span className="person" key={name}>
      <button disabled={!sheet} title={title ?? (sheet ? `Open ${name}` : `${name} has no page yet`)} onClick={() => void select(sheet!.path, 'doc')}>
        {sheet && typeof picture === 'string' && picture && <img src={toDisplaySrc(sheet.path, picture)} alt="" />}{name}
      </button>
      {remove && !locked && <button className="cut" title={`Remove ${name}`} onClick={remove}><Icon name="close" size={12} /></button>}
    </span>;
  }

  /** `more` are people whose own page makes the tie. It is removed there. */
  function row(label: string, field: 'love_interests' | 'allies', types: string[], more: Doc[] = []) {
    const mine = entries(doc, field);
    const taken = new Set([me, ...mine.map((e) => key(e.name)), ...more.map((d) => key(d.meta.title))]);
    const others = sheets.filter((d) => types.includes(d.meta.type) && !taken.has(key(d.meta.title)));
    return <>
      <dt>{label}</dt>
      <dd>
        {mine.map(({ entry, name }) => person(name, undefined, () => setMeta({ [field]: mine.filter((e) => e.entry !== entry).map((e) => e.entry) })))}
        {more.filter((d) => !mine.some((e) => key(e.name) === key(d.meta.title))).map((d) => person(d.meta.title, `Added on ${d.meta.title}’s page`))}
        {!locked && others.length > 0 && <select aria-label={`Add to ${label}`} value="" onChange={(e) => setMeta({ [field]: [...mine.map((m) => m.entry), e.target.value] })}>
          <option value="" disabled>＋ Add</option>
          {others.map((d) => <option key={d.path} value={d.meta.title}>{d.meta.title}</option>)}
        </select>}
        {!mine.length && !more.length && (locked || !others.length) && <span>None yet</span>}
      </dd>
    </>;
  }

  const lovedBy = pointHere('love_interests').filter((d) => !entries(doc, 'love_interests').some((e) => key(e.name) === key(d.meta.title)));
  const ties = entries(doc, 'relationships');
  return <dl className="connections" aria-label="Connections">
    {row('Love interest', 'love_interests', ['character'])}
    {lovedBy.length > 0 && <><dt>Loved by</dt><dd>{lovedBy.map((d) => person(d.meta.title))}</dd></>}
    {row('Allies', 'allies', ['character', 'faction'], pointHere('allies'))}
    {ties.length > 0 && <><dt>Also</dt><dd>{ties.map(({ entry, name, label }) => <span key={entry}>{person(name)}{label && ` ${label}`}</span>)}</dd></>}
  </dl>;
}
