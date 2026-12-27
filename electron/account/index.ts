import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AccountApi, Module, ModuleContext } from '../../core/contract';
import { commitAll } from '../../core/git';
import { createProject, readDoc, renameNode, saveDoc, writeSettings } from '../../core/project';
import { connection, downloadInto } from '../../core/sync';
import { github } from './github';

type Options = {
  openStory(root: string): Promise<unknown>;
  /** Every project on this computer. */
  projects(): Promise<{ root: string }[]>;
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

const author = { name: 'ChadGPT', email: 'writer@chadgpt.local' };

/** A blank first page in a folder that has no story yet. A README that is already there stays. */
async function startStory(root: string, title: string, adventure?: boolean) {
  const readme = path.join(root, 'README.md');
  const kept = await fs.readFile(readme, 'utf8').catch(() => undefined);
  const settings = await createProject(root, title);
  if (adventure) await writeSettings(root, { ...settings, adventure });
  // Replace GitScribe’s game tutorial before opening this new project in the editor.
  const chapter = await renameNode(root, 'Manuscript/start-here.md', adventure ? 'The beginning' : 'Chapter 1');
  await saveDoc(root, { ...await readDoc(root, chapter), body: '' });
  await fs.writeFile(readme, kept ?? `# ${title}\n\nA story written with ChadGPT.\n`);
  await commitAll(root, author, 'Started story');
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
          await ctx.gitLocked(() => startStory(root, title, adventure));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error('Free up some space and try again.');
          throw new Error('Couldn’t save your story. Check that ChadGPT can write to Documents and try again.');
        }
        await options.openStory(root);
        return { root };
      },
      async openGitHubStory({ repo, branch }) {
        if (!/^[\w-]+\/[\w.-]+$/.test(repo)) throw new Error('That isn’t a GitHub project.');
        const url = `https://github.com/${repo}.git`;
        for (const { root } of await options.projects()) {
          const { remote, target } = await connection(root).catch(() => ({ remote: undefined, target: undefined }));
          // A second copy would only drift apart from the one already here.
          if (remote?.replace(/(\.git)?\/?$/, '').toLowerCase() !== url.slice(0, -4).toLowerCase() || target?.folder) continue;
          await options.openStory(root);
          return { root };
        }
        const name = repo.split('/')[1];
        const root = await newFolder(path.join(documents, 'ChadGPT'), name);
        try {
          await ctx.gitLocked(async () => {
            const target = { branch, folder: '', pullRequest: false };
            if (!await downloadInto(root, url, target, author, ctx.secrets.get('github'))) await startStory(root, name);
          });
          await options.openStory(root);
        } catch (error) {
          await fs.rm(root, { recursive: true, force: true });
          throw error;
        }
        return { root };
      },
    },
    dispose,
  };
}
