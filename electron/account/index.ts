import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AccountApi, Module, ModuleContext } from '../../core/contract';
import { commitAll } from '../../core/git';
import { createProject, readDoc, renameNode, saveDoc, writeSettings } from '../../core/project';
import { github } from './github';

type Options = {
  openStory(root: string): Promise<unknown>;
  /** Pass app.getPath('documents') to follow Windows folder redirection. */
  documentsDir?: string;
};

async function newFolder(parent: string, title: string) {
  let stem = Array.from(title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-')).slice(0, 60).join('')
    .replace(/^[. ]+|[. ]+$/g, '') || 'Story';
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(stem)) stem = `_${stem}`;
  await fs.mkdir(parent, { recursive: true });
  // Claim the directory in one operation, including when two requests race for the same title.
  for (let i = 1; ; i++) {
    const root = path.join(parent, i === 1 ? stem : `${stem} (${i})`);
    try {
      await fs.mkdir(root);
      return root;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}

export function createAccountModule(ctx: ModuleContext, options: Options): Module<AccountApi> {
  const { dispose, ...accounts } = github(ctx);
  const documents = options.documentsDir ?? path.join(os.homedir(), 'Documents');
  return {
    api: {
      ...accounts,
      async getPrefs() { return ctx.prefs.get(); },
      async setPrefs(patch) { return ctx.prefs.set(patch); },
      async createStory(name, adventure) {
        const title = name.trim();
        if (!title) throw new Error('Give your story a title. You can change it later.');
        let root: string;
        try {
          root = await newFolder(path.join(documents, 'ChadGPT'), title);
          const settings = await createProject(root, title);
          if (adventure) await writeSettings(root, { ...settings, adventure });
          // Replace GitScribe’s game tutorial before opening this new project in the editor.
          const chapter = await renameNode(root, 'Manuscript/start-here.md', adventure ? 'The beginning' : 'Chapter 1');
          await saveDoc(root, { ...await readDoc(root, chapter), body: '' });
          await fs.writeFile(path.join(root, 'README.md'), `# ${title}\n\nA story written with ChadGPT.\n`);
          await ctx.gitLocked(() => commitAll(root, { name: 'ChadGPT', email: 'writer@chadgpt.local' }, 'Started story'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error('Free up some space and try again.');
          throw new Error('Couldn’t save your story. Check that ChadGPT can write to Documents and try again.');
        }
        await options.openStory(root);
        return { root };
      },
    },
    dispose,
  };
}
