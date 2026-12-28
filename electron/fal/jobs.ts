import { setTimeout as delay } from 'node:timers/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { isObject, payloads } from './result';
import type { FalSession } from './session';

export type Job = { index: number; endpoint_id: string; request_id: string; status_url?: string; response_url?: string };

const text = (value: unknown) => typeof value === 'string' ? value : undefined;

/** Jobs fal has accepted and not finished. A failed status lookup is not a failed job, so it stays in the list. */
export function pendingJobs(result: CallToolResult, endpoint?: unknown): Job[] {
  const jobs = new Map<string, Job>();
  for (const data of payloads(result)) {
    if (!isObject(data)) continue;
    for (const [i, item] of (Array.isArray(data.jobs) ? data.jobs : [data]).entries()) {
      if (!isObject(item) || item.terminal === true || item.result || /^(completed|failed|error|cancel|reject)/i.test(text(item.status) ?? '')) continue;
      const request_id = text(item.request_id);
      const endpoint_id = text(item.endpoint_id) ?? text(endpoint);
      if (!request_id || !endpoint_id || !(item.status_url || item.response_url)) continue;
      const index = typeof item.index === 'number' ? item.index : i;
      jobs.set(request_id, { index, endpoint_id, request_id, status_url: text(item.status_url), response_url: text(item.response_url) });
    }
  }
  return [...jobs.values()];
}

/**
 * fal answers a video request with a ticket and lets go after 40 seconds of waiting. The app keeps asking, because a
 * model that has to do it by itself tends to end its reply first, and then nobody collects the video.
 * Yields each reply in which something finished, and returns what was still running at the deadline.
 */
export async function* waitForJobs(session: FalSession, jobs: Job[], signal: AbortSignal, deadline: number): AsyncGenerator<CallToolResult, Job[]> {
  while (jobs.length && Date.now() < deadline) {
    const asked = Date.now();
    let result: CallToolResult | undefined;
    try {
      result = await session.call('wait_for_jobs', { jobs, timeout_seconds: 40 }, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!session.connected) throw error;
      // A dropped connection says nothing about the job. Ask again.
    }
    if (result && !result.isError) {
      const left = new Set(pendingJobs(result).map(job => job.request_id));
      const running = jobs.filter(job => left.has(job.request_id));
      if (running.length < jobs.length) {
        jobs = running;
        yield result;
      }
    }
    if (jobs.length) await delay(Math.max(0, 5_000 - (Date.now() - asked)), undefined, { signal });
  }
  return jobs;
}
