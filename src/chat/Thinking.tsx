import type { BrainId, BrainModel, Effort } from '../../core/contract';

const labels: Record<Effort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

export const modelInUse = (models: BrainModel[], { brain, model }: { brain: BrainId; model?: string }) =>
  models.find((m) => m.brain === brain && (model ? m.id === model : m.isDefault));

/** A level the newly picked model can also use, so changing models keeps the writer's choice. */
export const keptEffort = (model: BrainModel | undefined, effort?: Effort) => effort && model?.efforts.includes(effort) ? effort : undefined;

export function Thinking({ model, effort, disabled, className, onChange }: {
  model?: BrainModel; effort?: Effort; disabled?: boolean; className?: string; onChange: (effort?: Effort) => void;
}) {
  if (!model?.efforts.length) return null;
  const value = effort ?? model.defaultEffort ?? '';
  return <select className={className} aria-label="Thinking level" title="How long it thinks before answering. Higher is slower and uses more of your plan."
    value={value} disabled={disabled} onChange={(e) => onChange((e.target.value || undefined) as Effort | undefined)}>
    {/* ChatGPT keeps the last level it was given, so its default is always sent by name instead. */}
    {!model.defaultEffort && <option value="">Thinking: Default</option>}
    {model.efforts.map((e) => <option key={e} value={e}>Thinking: {labels[e]}</option>)}
  </select>;
}
