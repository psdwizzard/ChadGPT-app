import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import git from 'isomorphic-git';
import { commitAll, mergeCommit, stageAll } from '../core/git';
import { createProject } from '../core/project';
import { messagesFromLog } from '../core/story/history';

it('merges divergent message logs by id, keeping completed replies, independent card actions and both fact trails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chad-merge-'));
  const author = { name: 'Writer', email: 'writer@example.com' };
  try {
    await createProject(dir, 'Snow');
    const folder = path.join(dir, '.gitscribe', 'chats', 'one');
    fs.mkdirSync(folder, { recursive: true });
    const messages = path.join(folder, 'messages.jsonl');
    const chat = path.join(folder, 'chat.json');
    const facts = path.join(dir, '.gitscribe', 'facts.jsonl');
    const initial = { id: 'one', title: 'Book', updatedAt: 1, brain: 'claude' };
    const user = { id: 'question', role: 'user', createdAt: 1, text: 'Where?', status: 'done' };
    const assistant = { id: 'answer', role: 'assistant', createdAt: 2, text: 'At sea.', status: 'done' };
    const a = { id: '1', certainty: 'idea' }, b = { id: '2', certainty: 'canon' };
    const common = [user, { ...assistant, text: '', status: 'streaming' }, { ...assistant, changes: [a, b] }];
    const log = (rows: unknown[]) => rows.map(m => JSON.stringify(m) + '\n').join('');
    fs.writeFileSync(messages, log(common));
    fs.writeFileSync(chat, JSON.stringify(initial));
    fs.writeFileSync(facts, log([{ id: 'base' }]));
    const base = await commitAll(dir, author);
    fs.appendFileSync(messages, log([{ ...assistant, changes: [a, { ...b, undone: true }] }, { ...user, id: 'other', text: 'Other computer', createdAt: 5 }]));
    fs.writeFileSync(chat, JSON.stringify({ ...initial, archived: true, updatedAt: 5 }));
    fs.appendFileSync(facts, log([{ id: 'theirs' }]));
    await stageAll(dir);
    const other = await git.commit({ fs, dir, author, message: 'Laptop', parent: [base!], noUpdateBranch: true });
    fs.writeFileSync(messages, log([...common, { ...assistant, changes: [{ ...a, certainty: 'canon' }, b] }, { ...user, id: 'mine', text: 'Desktop', createdAt: 3 }]));
    fs.writeFileSync(chat, JSON.stringify({ ...initial, title: 'My book', updatedAt: 3 }));
    fs.writeFileSync(facts, log([{ id: 'base' }, { id: 'ours' }]));
    await commitAll(dir, author);
    expect((await mergeCommit(dir, author, other)).conflictCopies).toEqual([]);
    const merged = messagesFromLog(fs.readFileSync(messages, 'utf8'));
    expect(merged.map(m => m.text)).toEqual(['Where?', 'At sea.', 'Desktop', 'Other computer']);
    expect(merged[1].changes).toMatchObject([{ certainty: 'canon' }, { undone: true }]);
    expect(JSON.parse(fs.readFileSync(chat, 'utf8'))).toMatchObject({ title: 'My book', archived: true });
    expect(fs.readFileSync(facts, 'utf8')).toBe(log([{ id: 'base' }, { id: 'ours' }, { id: 'theirs' }]));
    expect(await commitAll(dir, author)).toBeNull();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
