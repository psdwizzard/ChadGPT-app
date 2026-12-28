import fs from 'node:fs/promises';
import path from 'node:path';
import type { BrainTool } from '../../core/contract';
import { projectPath } from '../story/storage';
import { isFalFile } from './media';
import { isObject, payloads } from './result';
import type { FalSession } from './session';

const LIMIT = 90 * 1024 * 1024;

/** fal can only use files it can reach, and its own upload tool expects the caller to send the bytes. */
export function uploadTool(session: FalSession, root: () => string | null): BrainTool {
  return {
    name: 'upload_story_media',
    description: 'fal: send a picture, video or sound that is saved in this story to fal, and get the URL a model needs as input. Use it to animate or edit a picture that is on a sheet or attached to a message. Costs nothing.',
    inputSchema: { type: 'object', required: ['path'], additionalProperties: false,
      properties: { path: { type: 'string', description: 'Path in the story, such as assets/portrait.png' } } },
    async call(args, turn) {
      const signal = AbortSignal.any([turn.signal, session.signal]);
      const story = root();
      const rel = String(args.path ?? '');
      if (!story || !/^(assets|\.gitscribe\/cache\/media)\//.test(rel)) return { isError: true, text: 'Choose a file from the assets folder of this story.' };
      try {
        const bytes = await fs.readFile(await projectPath(story, rel));
        if (!bytes.length || bytes.length > LIMIT) return { isError: true, text: 'That file is empty or too big for fal. The limit is 90 MB.' };
        const reply = await session.call('upload_file', { prepare_upload: true, file_name: path.basename(rel), file_size: bytes.length }, signal);
        for (const slot of payloads(reply)) {
          if (!isObject(slot) || typeof slot.upload_url !== 'string' || typeof slot.file_url !== 'string') continue;
          if (!isFalFile(slot.upload_url) || !isFalFile(slot.file_url)) break;
          const headers = isObject(slot.headers) ? slot.headers as Record<string, string> : undefined;
          const sent = await fetch(slot.upload_url, { method: 'PUT', headers, body: bytes, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]) });
          await sent.body?.cancel();
          if (!sent.ok) break;
          return { text: JSON.stringify({ url: slot.file_url }) };
        }
      } catch (error) {
        if (turn.signal.aborted) return { isError: true, text: 'Stopped.' };
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { isError: true, text: 'There is no such file in this story.' };
      }
      return { isError: true, text: 'Could not send the file to fal. Try once more, then tell the writer.' };
    },
  };
}
