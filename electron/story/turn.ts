import type { BrainRunner, BrainTurn, ChatInfo, ChatMessage, StoryChange, ToolCallContext, ToolSource } from '../../core/contract';
import { rememberAsset } from './changes';
import { instructions, loadMemory, question, saveMemory, sinceLastReply } from './memory';
import { mergeChanges, type Organizer } from './organizer';
import { StoryServer } from './server';
import { messageFor, StoryStore } from './storage';
import { writerTools } from './tools';

export type Dependencies = { runner: BrainRunner; sources: ToolSource[] };
const compact = `Before starting a fresh thread, return only an updated rolling memory (under 700 words): writer decisions, style, canon versus suggestions, chronology, exact names, document paths, unresolved questions and next steps. Keep relevant previous memory. No chat reply, prose edits or media.`;

export async function runTurn(store: StoryStore, server: StoryServer, organizer: Organizer, deps: Dependencies, chat: ChatInfo,
  user: ChatMessage, initial: ChatMessage, signal: AbortSignal) {
  const { ctx } = store;
  const ids = { chatId: chat.id, messageId: initial.id };
  const reply = { ...initial };
  const cards: StoryChange[] = [];
  let checkpoints = Promise.resolve();
  let checkpointError: unknown;
  let summary = '', tokens = 0, count = 0;
  let threadId: string | null = null, previousHash: string | undefined;

  async function persist() {
    const log = await store.log(chat.id);
    const saved = log.messages[log.positions.get(reply.id)!]?.changes;
    // The writer can act on an earlier card while the reply is still streaming.
    // The organizer may be adding its own cards to this same reply.
    if (cards.length || saved) reply.changes = mergeChanges(cards.map(c => saved?.find(s => s.id === c.id) ?? c), saved ?? []);
    return store.append(chat.id, { ...reply });
  }

  const call: ToolCallContext = { ...ids, signal, addChange(change) {
    cards.push(change);
    ctx.emit({ type: 'chat-change', ...ids, change });
    // A source may invoke this callback inside its own writeStory lock. Queue, never nest.
    checkpoints = checkpoints.then(() => store.write(async () => {
      await persist();
      if (change.kind === 'media') await rememberAsset(store, change);
    })).catch(error => { checkpointError = error; });
  } };

  try {
    const memory = await loadMemory(store, chat);
    previousHash = memory.hash;
    count = memory.count;
    threadId = memory.thread?.id ?? null;
    tokens = memory.thread?.tokens ?? 0;
    const { prompt, images } = await question(store, user);
    const news = await sinceLastReply(store, chat.id);
    const restart = `Previous memory:\n${memory.summary || '(none)'}\nRecent messages (older ones available via search_chats):\n${memory.recent}\n\n`;
    let needsMemory = false;

    const brief = (await store.index.refresh()).brief();
    const standing = `${instructions}\nCurrent chat: ${chat.id}. Story brief (partial):\n${brief}`;

    async function run(saving: boolean) {
      const grant = await server.grant(call, saving ? [] : writerTools(store, organizer), saving ? [] : deps.sources, () => ctx.root() === store.root);
      try {
        // Only a lost resume can retry; never replay a turn after visible output or a write.
        for (let attempt = 0; attempt < 2; attempt++) {
          signal.throwIfAborted();
          const turn: BrainTurn = { brain: chat.brain, model: chat.model, effort: chat.effort, signal, mcp: grant.mcp,
            threadId, instructions: standing, images: saving ? [] : images,
            prompt: saving ? `${compact}\nPrevious memory: ${memory.summary}\n${threadId ? '' : memory.recent + '\n' + JSON.stringify({ user, reply })}` :
              (!threadId && memory.count ? restart + 'Current request:\n' : '') + news + prompt };
          let lost = false, metered = false;
          const writes = cards.length;
          for await (const event of deps.runner.run(turn)) {
            signal.throwIfAborted();
            if (ctx.root() !== store.root) throw new Error('The open story changed.');
            switch (event.type) {
              case 'thread': threadId = event.threadId; break;
              case 'delta':
                if (saving) summary += event.text;
                else {
                  reply.text += event.text;
                  ctx.emit({ type: 'chat-delta', ...ids, text: event.text });
                }
                break;
              case 'activity':
                if (!saving) ctx.emit({ ...event, type: 'chat-activity', ...ids });
                break;
              case 'usage':
                metered = true;
                tokens = event.contextTokens;
                if (tokens >= (event.contextWindow || 100000) * 0.7) needsMemory = true;
                break;
              case 'compacted': needsMemory = true; break;
              case 'error': throw new Error(event.message);
              case 'done':
                if (!metered) {
                  tokens += Math.ceil((turn.prompt.length + reply.text.length + (turn.threadId ? 0 : standing.length)) / 3);
                  if (tokens >= 70000) needsMemory = true;
                }
                return;
              case 'thread-lost':
                if (!turn.threadId || attempt || cards.length !== writes || (saving ? summary : reply.text)) {
                  throw new Error('Chad lost the conversation. Your messages are saved. Please try again.');
                }
                threadId = null;
                tokens = 0;
                lost = true;
                break;
            }
            if (lost) break;
          }
          if (!lost) throw new Error('Chad stopped replying. Please try again.');
        }
      } finally { await grant.revoke(); }
    }

    await run(false);
    if (needsMemory) {
      ctx.emit({ type: 'chat-compacting', chatId: chat.id, active: true });
      try {
        await run(true);
        summary = summary.trim().slice(0, 6000);
      } catch (error) {
        summary = '';
        if (signal.aborted) throw error;
        // Keep the finished reply. The next turn can still recover the transcript verbatim.
        ctx.emit({ type: 'chat-activity', ...ids, id: 'memory', label: 'Could not shorten the chat. Messages are saved.', status: 'error' });
      } finally {
        threadId = null;
        ctx.emit({ type: 'chat-compacting', chatId: chat.id, active: false });
      }
    }
    reply.status = 'done';
  } catch (error) {
    reply.status = signal.aborted ? 'stopped' : 'error';
    if (!signal.aborted) reply.error = messageFor(error);
  }

  await checkpoints;
  try {
    await store.write(async () => {
      if (checkpointError) { reply.status = 'error'; reply.error = messageFor(checkpointError); }
      const log = await persist();
      // Never bind a thread to new messages that arrived by sync while the model was answering.
      if (reply.status === 'done' && log.messages.length === count + 2 && log.hashes[count - 1] === previousHash &&
          log.messages[count].id === user.id && log.messages[count + 1].id === reply.id) {
        await saveMemory(store, chat, log.hashes[count + 1], count + 2, summary, threadId, tokens);
      }
    });
  } catch (error) {
    reply.status = 'error';
    reply.error = `Could not save the reply. ${messageFor(error)}`;
  }
  return reply;
}
