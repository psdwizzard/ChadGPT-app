import { randomUUID } from 'node:crypto';
import type { ModuleContext, SpendAnswer, SpendRequest, ToolCallContext } from '../../core/contract';
import { isObject, payloads, type Fields } from './result';
import type { FalSession } from './session';

// Never infer that a newly advertised tool is free from its name, description or annotations.
export const billable = ['run_model', 'submit_job', 'submit_jobs'];
export const nonBillable = [
  'search_models', 'get_model_schema', 'get_pricing', 'estimate_cost', 'search_docs', 'recommend_model',
  'check_job', 'get_job_result', 'wait_for_jobs', 'cancel_job', 'get_submission', 'get_job_recipe',
  'upload_file', 'verify_upload', 'upload_attachment', 'get_changelog', 'check_account_status',
  'get_free_request_availability', 'inspect_images', 'library_create', 'library_search', 'library_update',
  'list_accounts', 'open_home', 'open_library', 'open_media_file', 'prepare_media_transform',
  'prepare_media_workflow', 'read_guidance', 'resolve_model_inputs', 'search_guidance', 'search_mentions',
  'search_request_history', 'select_account', 'show_credits', 'show_free_generations', 'show_media',
];
// `send_feedback` is left out on purpose: it could send story text to fal without the writer knowing.

type Quote = { usd: number; unit?: string };

function price(value: unknown, model: string): Quote | undefined {
  if (typeof value === 'string') {
    const match = value.match(/^(?:USD\s*|\$)(\d+(?:\.\d+)?)(?:\s*(?:per\s+|\/)([\w -]+))?$/i);
    if (match) return { usd: Number(match[1]), unit: match[2] };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const quote = price(item, model);
      if (quote) return quote;
    }
  }
  if (!isObject(value) || (value.endpoint_id && value.endpoint_id !== model)) return;
  if (value.currency && value.currency !== 'USD') return;
  const total = value.estimated_cost_usd ?? value.total_price_usd;
  const amount = total ?? value.unit_price ?? value.price_usd ?? value.price;
  const usd = typeof amount === 'string' && amount.trim() ? Number(amount) : amount;
  if (typeof usd === 'number' && Number.isFinite(usd) && usd >= 0) {
    const unit = value.unit ?? value.billing_unit;
    return { usd, unit: total == null && typeof unit === 'string' ? unit : undefined };
  }
  for (const key of ['prices', 'pricing', 'data', 'result', model]) {
    if (Object.hasOwn(value, key)) {
      const quote = price(value[key], model);
      if (quote) return quote;
    }
  }
}

async function quote(session: FalSession, tools: Set<string>, request: Fields, signal: AbortSignal) {
  const { endpoint_id, input } = request;
  if (typeof endpoint_id !== 'string') return;
  for (const name of ['estimate_cost', 'get_pricing']) {
    if (!tools.has(name) || (name === 'estimate_cost' && !isObject(input))) continue;
    try {
      const args = name === 'estimate_cost' ? { endpoint_id, input } : { endpoint_id };
      const result = await session.call(name, args, signal, 6_000);
      if (result.isError) continue;
      for (const data of payloads(result)) {
        const found = price(data, endpoint_id);
        if (found) return found;
      }
    } catch {
      // fal can throttle pricing separately. No quote still requires an explicit tap.
      signal.throwIfAborted();
    }
  }
}

export class SpendGate {
  private pending = new Map<string, { chatId: string; resolve: (allowed: boolean) => void }>();

  constructor(private ctx: ModuleContext) {}

  answer(id: string, answer: SpendAnswer) {
    const request = this.pending.get(id);
    if (!request) return; // a late tap must not grant anything
    const { spendFreely } = this.ctx.prefs.get();
    if (answer === 'all') this.ctx.prefs.set({ spendFreely: 'all' });
    else if (answer === 'chat' && spendFreely !== 'all') this.ctx.prefs.set({ spendFreely: [...new Set([...spendFreely ?? [], request.chatId])] });
    request.resolve(answer === 'once' || answer === 'chat' || answer === 'all');
    // Cards already waiting behind this one are covered by the same answer.
    if (answer === 'chat' || answer === 'all') {
      for (const { chatId, resolve } of this.pending.values()) if (this.allowed(chatId)) resolve(true);
    }
  }

  private allowed(chatId: string) {
    const { spendFreely } = this.ctx.prefs.get();
    return spendFreely === 'all' || !!spendFreely?.includes(chatId);
  }

  async approve(session: FalSession, tools: Set<string>, name: string, args: Fields, { chatId, root }: ToolCallContext, signal: AbortSignal) {
    const jobs = name === 'submit_jobs' ? args.requests : [args];
    if (!Array.isArray(jobs) || !jobs.length || jobs.length > 16 ||
        !jobs.every(job => isObject(job) && typeof job.endpoint_id === 'string' && job.endpoint_id.trim())) return false;
    if (this.allowed(chatId)) return true;
    const quotes = await Promise.all(jobs.map(job => quote(session, tools, job, signal)));
    signal.throwIfAborted();
    if (this.allowed(chatId)) return true; // answered on another card while this one was being priced
    const request: SpendRequest = {
      id: randomUUID(), chatId, model: [...new Set(jobs.map(job => job.endpoint_id))].join(', '),
      title: jobs.length === 1 ? 'Run this model on fal?' : `Run ${jobs.length} jobs on fal?`,
    };
    // A unit rate is not a total. Never show a partial sum as the batch estimate.
    if (quotes.every(q => q && !q.unit)) {
      request.priceUsd = quotes.reduce((total, q) => total + q!.usd, 0);
    } else if (jobs.length === 1 && quotes[0]) {
      request.priceUsd = quotes[0].usd;
      request.title += ` Price per ${quotes[0].unit}.`;
    } else if (quotes.some(Boolean)) {
      request.title += ' Rates: ' + quotes.map(q => q ? `$${q.usd}${q.unit ? ` per ${q.unit}` : ''}` : 'unknown').join(', ');
    }

    const { promise, resolve } = Promise.withResolvers<boolean>();
    const deny = () => resolve(false);
    // Time to notice the card and think. electron/agent lets a tool call run longer than this.
    const timer = setTimeout(deny, 5 * 60_000);
    signal.addEventListener('abort', deny, { once: true });
    this.pending.set(request.id, { chatId, resolve });
    try {
      this.ctx.emit({ type: 'spend-request', request, root });
      return await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', deny);
      this.pending.delete(request.id);
    }
  }
}
