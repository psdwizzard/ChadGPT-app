// A GitHub login this computer already has. gh keeps its active login in one system keychain
// slot no matter which config folder is used, so a second sign-in could disturb it. Reusing it
// only reads.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { installGh } from './install';
import { environment, run } from './login';

function configDir() {
  const { GH_CONFIG_DIR, XDG_CONFIG_HOME, APPDATA } = process.env;
  if (GH_CONFIG_DIR) return GH_CONFIG_DIR;
  if (XDG_CONFIG_HOME) return path.join(XDG_CONFIG_HOME, 'gh');
  if (process.platform === 'win32' && APPDATA) return path.join(APPDATA, 'GitHub CLI');
  return path.join(os.homedir(), '.config', 'gh');
}

/** The username, read from gh's settings without opening the keychain. */
export async function existingLogin(): Promise<string | undefined> {
  try {
    const user = YAML.parse(await fs.readFile(path.join(configDir(), 'hosts.yml'), 'utf8'))?.['github.com']?.user;
    return typeof user === 'string' && user ? user : undefined;
  } catch {
    return undefined; // gh was never set up here.
  }
}

export async function existingToken(dataDir: string, signal: AbortSignal) {
  const file = await installGh(dataDir, signal);
  const home = os.homedir();
  // Unlike a new sign-in, this needs the real home folder: that is where the keychain is found.
  const env = { ...environment(configDir()), HOME: home, USERPROFILE: home, GH_CACHE_DIR: undefined, GIT_CONFIG_GLOBAL: undefined };
  const token = (await run(file, home, ['auth', 'token', '--hostname', 'github.com'], signal, undefined, env)).trim();
  if (!token || /\s/.test(token)) throw new Error('That GitHub login can’t be used. Sign in with a code instead.');
  return token;
}
