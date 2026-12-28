import type { BrainTool, FalApi, FalStatus, Module, ModuleContext, ToolSource } from '../../core/contract';
import { pendingJobs, waitForJobs } from './jobs';
import { saveMedia } from './media';
import { replyText } from './result';
import { FalSession } from './session';
import { billable, nonBillable, SpendGate } from './spend';
import { uploadTool } from './upload';

const outputTools = ['run_model', 'submit_job', 'submit_jobs', 'get_job_result', 'check_job', 'wait_for_jobs', 'show_media'];
// Together with one last 75-second request, less than the 12 minutes electron/agent allows a tool call.
const PATIENCE = 10 * 60_000;

function offeredTool(ctx: ModuleContext, session: FalSession, gate: SpendGate, tools: Set<string>, tool: Omit<BrainTool, 'call'>): BrainTool {
  const { name } = tool;
  const paid = billable.includes(name);
  return {
    ...tool,
    async call(args, turn) {
      const signal = AbortSignal.any([turn.signal, session.signal]);
      const root = ctx.root();
      if (!root) return { isError: true, text: 'Open a story first.' };
      const deadline = Date.now() + PATIENCE;
      try {
        signal.throwIfAborted();
        if (paid && !await gate.approve(session, tools, name, args, turn.chatId, signal)) {
          return { isError: true, text: 'Not approved. Nothing was sent for generation. Do not ask again this turn.' };
        }
        signal.throwIfAborted();
        if (ctx.root() !== root) return { isError: true, text: 'The open story changed. Try again there.' };
        const result = await session.call(name, args, signal);
        const text = replyText(result);
        if (result.isError) return { text, isError: true };
        if (!outputTools.includes(name)) return { text };
        const reply = [text, ...await saveMedia(ctx, root, turn, signal, result)];
        const jobs = tools.has('wait_for_jobs') ? pendingJobs(result, args.endpoint_id) : [];
        if (jobs.length) {
          const waiting = waitForJobs(session, jobs, signal, deadline);
          let step = await waiting.next();
          for (; !step.done; step = await waiting.next()) {
            reply.push(replyText(step.value), ...await saveMedia(ctx, root, turn, signal, step.value));
          }
          reply.push(step.value.length
            ? `Still being made. Nothing is wrong. Call wait_for_jobs again now with exactly these, before you end your reply, and never submit them again: ${JSON.stringify({ jobs: step.value })}`
            : 'The app waited for every job. The last reply above is the current one.');
        }
        return { text: reply.join('\n') };
      } catch {
        if (turn.signal.aborted) return { isError: true, text: 'Stopped.' };
        if (!session.connected) return { isError: true, text: 'Sign in to fal again.' };
        const text = paid ? 'No reply from fal. The job may have started. Check existing jobs. Do not submit it again.'
          : 'Could not reach fal. Check your connection and try again.';
        return { isError: true, text };
      }
    },
  };
}

export function createFalModule(ctx: ModuleContext): Module<FalApi> & { source: ToolSource } {
  let session = new FalSession(ctx);
  let login: Promise<FalStatus> | undefined;
  const gate = new SpendGate(ctx);

  const source: ToolSource = {
    async tools() {
      const current = session;
      if (!current.connected) return [];
      try {
        const list = await current.list();
        if (!current.connected) return [];
        const names = new Set(list.map(tool => tool.name));
        const offered = list.filter(tool => nonBillable.includes(tool.name) || billable.includes(tool.name)).map(tool =>
          offeredTool(ctx, current, gate, names, {
            name: tool.name, inputSchema: tool.inputSchema, description: `fal: ${tool.description ?? tool.name}`,
          }));
        return names.has('upload_file') ? [...offered, uploadTool(current, ctx.root)] : offered;
      } catch {
        // An offline optional service must never stop a writing turn.
        return [];
      }
    },
  };

  const api: FalApi = {
    async falStatus() {
      if (session.connected) {
        try { await session.ensureToken(); } catch { /* A rejected grant clears the session; offline keeps it. */ }
      }
      return { connected: session.connected };
    },
    async connectFal() {
      if (login) return login;
      if (session.signal.aborted) session = new FalSession(ctx);
      const current = session;
      login = current.login().then(() => ({ connected: current.connected })).catch(() => {
        throw new Error('Could not connect to fal. Check your connection and try signing in again.');
      }).finally(() => { if (session === current) login = undefined; });
      return login;
    },
    async disconnectFal() {
      login = undefined;
      ctx.prefs.set({ spendFreely: undefined }); // the next account may be someone else's money
      await session.close(true);
      return { connected: false };
    },
    async answerSpend(id, answer) { gate.answer(id, answer); },
  };
  return { api, source, dispose: () => session.close(false) };
}
