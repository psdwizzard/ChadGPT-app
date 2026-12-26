import type { ChatInfo, ChatMessage, StoryChange } from '../contract';

/** An in-progress reply, the completed reply and later card actions share an id. */
export function messagesFromLog(log: string): ChatMessage[] {
  const latest = new Map<string, ChatMessage>();
  for (const line of log.split('\n')) {
    if (!line.trim()) continue;
    let m: ChatMessage;
    try {
      m = JSON.parse(line);
    } catch {
      continue; // Half a line from a crash or power cut. One lost line must not hide the whole chat.
    }
    if (!m?.id || typeof m.text !== 'string') continue;
    latest.set(m.id, m);
  }
  return [...latest.values()];
}

function combineChanges(first: StoryChange[], second: StoryChange[]) {
  const changes = new Map(first.map(c => [c.id, c]));
  for (const c of second) {
    const old = changes.get(c.id);
    if (!old) changes.set(c.id, c);
    else {
      // Different machines can act on different cards in the very same reply.
      if (c.undone) old.undone = true;
      if (c.certainty === 'canon') old.certainty = 'canon';
    }
  }
  return [...changes.values()];
}

export function unionMessages(ours: string, theirs: string): string {
  const messages = new Map(messagesFromLog(ours).map(m => [m.id, m]));
  for (const m of messagesFromLog(theirs)) {
    const old = messages.get(m.id);
    if (!old) messages.set(m.id, m);
    else {
      const newer = old.status === 'streaming' && (m.status !== 'streaming' || m.text.length > old.text.length) ? m : old;
      if (old.changes || m.changes) newer.changes = combineChanges(old.changes ?? [], m.changes ?? []);
      messages.set(m.id, newer);
    }
  }
  // Stable for equal clocks (in particular user/reply pairs). Never sort a single log by random ULIDs.
  return [...messages.values()].sort((a, b) => a.createdAt - b.createdAt).map(m => JSON.stringify(m) + '\n').join('');
}

export function mergeChatInfo(ours: string, theirs: string, base?: string): string {
  const a: ChatInfo = JSON.parse(ours), b: ChatInfo = JSON.parse(theirs);
  const previous: ChatInfo | undefined = base && JSON.parse(base);
  const [latest, other] = a.updatedAt >= b.updatedAt ? [a, b] : [b, a];
  if (previous) {
    if (latest.title === previous.title) latest.title = other.title;
    if (latest.archived === previous.archived) latest.archived = other.archived;
    if (latest.brain === previous.brain && latest.model === previous.model) {
      latest.brain = other.brain;
      latest.model = other.model;
    }
  }
  return JSON.stringify(latest, null, 2) + '\n';
}
