// Per-machine app settings (not part of any project): recent projects, the writer's name,
// and the GitHub token, which is encrypted with the OS keychain via safeStorage.
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PREFS, type ChadPrefs } from '../core/contract';

type Stored = {
  recent: string[];
  author?: { name: string; email: string };
  tokenEnc?: string;
  /** Other sign-ins (fal, the browser clipper), each encrypted like the GitHub token. */
  secretsEnc?: Record<string, string>;
  chad?: Partial<ChadPrefs>;
  lastProject?: string;
  theme?: 'dark' | 'light';
};

const file = () => path.join(app.getPath('userData'), 'gitscribe-config.json');

function load(): Stored {
  try {
    return { recent: [], ...JSON.parse(fs.readFileSync(file(), 'utf8')) };
  } catch {
    return { recent: [] };
  }
}

function save(s: Stored) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(s, null, 2));
}

function encrypt(value: string) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is not available on this computer.');
  return safeStorage.encryptString(value).toString('base64');
}

function decrypt(value: string | undefined) {
  if (!value) return undefined;
  try {
    return safeStorage.decryptString(Buffer.from(value, 'base64'));
  } catch {
    return undefined;
  }
}

export const config = {
  get: load,
  patch(p: Partial<Stored>) {
    save({ ...load(), ...p });
  },
  addRecent(dir: string) {
    const s = load();
    s.recent = [dir, ...s.recent.filter((d) => d !== dir)].slice(0, 10);
    s.lastProject = dir;
    save(s);
  },
  removeRecent(dir: string) {
    const s = load();
    s.recent = s.recent.filter((d) => d !== dir);
    if (s.lastProject === dir) s.lastProject = undefined;
    save(s);
  },
  getToken(): string | undefined {
    return decrypt(load().tokenEnc);
  },
  setToken(token: string | null) {
    save({ ...load(), tokenEnc: token ? encrypt(token) : undefined });
  },
  /** `github` is the token sync uses; everything else is kept beside it. */
  getSecret(key: string): string | undefined {
    return key === 'github' ? config.getToken() : decrypt(load().secretsEnc?.[key]);
  },
  setSecret(key: string, value: string | null) {
    if (key === 'github') return config.setToken(value);
    const secretsEnc = { ...load().secretsEnc };
    if (value) secretsEnc[key] = encrypt(value);
    else delete secretsEnc[key];
    save({ ...load(), secretsEnc });
  },
  getPrefs(): ChadPrefs {
    return { ...DEFAULT_PREFS, ...load().chad };
  },
  setPrefs(patch: Partial<ChadPrefs>): ChadPrefs {
    const chad = { ...config.getPrefs(), ...patch };
    save({ ...load(), chad });
    return chad;
  },
};
