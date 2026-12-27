// Searching the story. It runs on this computer over the pages themselves, so it costs nothing.
import { useDeferredValue, useMemo } from 'react';
import type { Editor } from '@tiptap/react';
import { pictureField } from '../../core/doctypes';
import { findPages, plainQuotes, ProjectSearch, wordFinder } from '../../core/search';
import type { BinderNode } from '../../core/types';
import { toDisplaySrc } from '../app/paths';
import { useDocsByPath } from '../app/useProjectDocs';

/** A page to open, and which match on it to show. */
export type Jump = { path: string; terms: string[]; n: number };

export function Found({ query, pages, open }: { query: string; pages: Record<string, BinderNode[]>; open: (jump: Jump) => void }) {
  const byPath = useDocsByPath();
  const wanted = useDeferredValue(query);
  const docs = useMemo(() => Object.values(pages).flat().flatMap((p) => byPath.get(p.path) ?? []), [pages, byPath]);
  const exact = useMemo(() => findPages(docs, wanted), [docs, wanted]);
  // Only when nothing matches: a misspelled name should still find its page.
  const close = useMemo(() => exact.length || !wanted.trim() ? [] : new ProjectSearch(docs).search(wanted, 20), [exact, docs, wanted]);
  const hits = exact.length ? exact : close.map((h) => ({ path: h.path, total: 0, terms: [], passages: [] }));

  return <div className="found" role="region" aria-label="Search results">
    {!exact.length && <p>{close.length ? 'No exact match. These are close:' : 'Nothing found.'}</p>}
    {Object.entries(pages).map(([name, list]) => {
      const here = new Set(list.map((p) => p.path));
      const found = hits.filter((h) => here.has(h.path));
      return found.length > 0 && <section key={name} aria-label={`${name} results`}>
        <h3>{name}</h3>
        {found.map((hit) => {
          const { meta } = byPath.get(hit.path)!;
          const picture = meta[pictureField(meta.type) ?? ''];
          return <div key={hit.path}>
            <button onClick={() => open({ path: hit.path, terms: hit.terms, n: 0 })}>
              {typeof picture === 'string' && picture && <img src={toDisplaySrc(hit.path, picture)} alt="" />}
              <b>{meta.title}</b>
              {hit.total > 0 && <small>{hit.total} {hit.total === 1 ? 'match' : 'matches'}</small>}
            </button>
            {hit.passages.map(({ before, match, after, n }) => <button className="line" key={n} onClick={() => open({ path: hit.path, terms: hit.terms, n })}>
              {before}<mark>{match}</mark>{after}
            </button>)}
          </div>;
        })}
      </section>;
    })}
  </div>;
}

/** Scroll to a match and mark it. It is only marked, not selected, so a stray key can't replace it. */
export function showMatch(editor: Editor, { terms, n }: Jump) {
  if (!terms.length) return;
  const finder = wordFinder(terms);
  let left = n, at: { from: number; to: number } | undefined;
  editor.state.doc.descendants((node, pos) => {
    if (left < 0 || !node.isTextblock) return left >= 0;
    // One character for anything that is not text keeps the positions right.
    const text = plainQuotes(node.textBetween(0, node.content.size, undefined, '\ufffc'));
    for (const m of text.matchAll(finder)) {
      if (left-- > 0) continue;
      at = { from: pos + 1 + m.index, to: pos + 1 + m.index + m[0].length };
      break;
    }
    return false;
  });
  if (!at) return;
  const start = editor.view.domAtPos(at.from, 1), end = editor.view.domAtPos(at.to, -1);
  const range = new Range();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  CSS.highlights.set('found', new Highlight(range));
  (start.node instanceof Element ? start.node : start.node.parentElement!).scrollIntoView({ block: 'center' });
  return () => { CSS.highlights.delete('found'); };
}
