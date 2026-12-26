// The organizer works beside the chat. This is where the writer sees it, stops it and chooses its agent.
import { useEffect, useState } from 'react';
import type { BrainId, BrainModel, ChadPrefs } from '../../core/contract';
import { api } from '../app/api';
import { keptEffort, modelInUse, Thinking } from './Thinking';
import { report, type Session } from './session';

export function Filing({ session }: { session: Session }) {
  const filing = session.use((s) => s.filing);
  const chatting = session.use((s) => s.current);
  if (!filing || !chatting || (!filing.active && !filing.left)) return null;
  const { active, label, left, error } = filing;
  const more = left > 1 ? ` · ${left - 1} more to go` : '';
  return <div className="filing" role="status">
    {active && <i className="pulse" />}
    <span title={error}>{active ? <><b>Organizer</b> {label}{more}</> : error ? <><b>Organizer stopped.</b> {error}</> : <><b>Organizer paused.</b> {left} left to file</>}</span>
    {active ? <button onClick={() => void api.stopFiling().catch(report)}>Pause</button>
      : <button onClick={() => void api.resumeFiling().catch(report)}>{error ? 'Try again' : 'Continue'}</button>}
  </div>;
}

const names: Record<BrainId, string> = { chatgpt: 'ChatGPT', claude: 'Claude' };

export function OrganizerModel({ brains, onError }: { brains: BrainId[]; onError: (message: string) => void }) {
  const [chosen, setChosen] = useState<ChadPrefs['organizer'] | null>(null);
  const [models, setModels] = useState<BrainModel[]>([]);
  const signedIn = brains.join();
  useEffect(() => {
    let active = true;
    void api.getPrefs().then((prefs) => { if (active) setChosen(prefs.organizer); }, (e: Error) => onError(e.message));
    void Promise.all(brains.map((id) => api.brainModels(id).catch(() => []))).then((lists) => { if (active) setModels(lists.flat()); });
    return () => { active = false; };
  }, [signedIn]);
  if (chosen === null) return null;
  const value = chosen ? JSON.stringify([chosen.brain, chosen.model ?? '']) : '';
  const known = !chosen || models.some((m) => m.brain === chosen.brain && m.id === chosen.model);
  const save = (organizer: ChadPrefs['organizer']) =>
    void api.setPrefs({ organizer }).then((prefs) => setChosen(prefs.organizer), (error: Error) => onError(error.message));
  return <><select className="field" aria-label="Organizer agent" value={value} onChange={(e) => {
    const [brain, model] = e.target.value ? JSON.parse(e.target.value) as [BrainId, string] : [];
    const next = brain && { brain, model: model || undefined };
    save(next && { ...next, effort: keptEffort(modelInUse(models, next), chosen?.effort) });
  }}>
    <option value="">Same as chat</option>
    {!known && <option value={value}>{chosen!.model ?? names[chosen!.brain]}</option>}
    {models.map((m) => <option key={`${m.brain}:${m.id}`} value={JSON.stringify([m.brain, m.id])}>{names[m.brain]}: {m.label}</option>)}
  </select>
  {chosen && <Thinking className="field" model={modelInUse(models, chosen)} effort={chosen.effort} onChange={(effort) => save({ ...chosen, effort })} />}</>;
}
