import type { BrainEvent, BrainId } from '../../core/contract';
import { names } from './install';

// Provider diagnostics can include prompts and HTTP headers. Classify, never relay them.
export function failure(id: BrainId, detail: unknown, resuming = false): BrainEvent {
  const text = detail instanceof Error ? detail.message : JSON.stringify(detail) ?? '';
  const name = names[id];
  if (resuming && /no rollout found|no conversation found|(?:thread|session|conversation|rollout)[^\n]{0,100}(?:not found|missing|does not exist)|invalid (?:thread|session) id/i.test(text)) {
    return { type: 'thread-lost' };
  }
  if (/unauthorized|authenticat|not logged in|not signed in|sign in again|please (?:run )?\/?login|token.{0,24}expired|invalid.{0,12}(key|token)|\b401\b/i.test(text)) {
    return { type: 'error', kind: 'auth', message: `Sign in to ${name} again to keep going.` };
  }
  if (/usage.?limit|rate.?limit|spend.?limit|budget.?exceeded|quota|out of credits|\b429\b|hit your .*limit/i.test(text)) {
    return { type: 'error', kind: 'limit', message: `You’ve reached your ${name} limit. Try later or switch brains.` };
  }
  return { type: 'error', kind: 'other', message: `${name} stopped answering. Please try again.` };
}

export function activity(id: string, tool: string, status: 'running' | 'done' | 'error'): BrainEvent {
  const label = /web.?search/i.test(tool) ? 'Searching the web'
    : /submit_job|wait_for_jobs/i.test(tool) ? 'Making media. A video can take a few minutes'
    : /run_model|get_job|check_job|show_media|generate/i.test(tool) ? 'Making media'
    : /model|pricing|estimate_cost|upload|guidance/i.test(tool) ? 'Checking fal'
    : /import_text/.test(tool) ? 'Putting it in your book'
    : /ask_organizer/.test(tool) ? 'Handing it to the organizer'
    : /build_sheets/.test(tool) ? 'Building people, places and events'
    : /next_part|read_source/.test(tool) ? 'Reading your story'
    : /write|append|edit|create|replace|correct|file_fact/i.test(tool) ? 'Updating your story'
    : 'Checking your story';
  return { type: 'activity', id, label, status };
}
