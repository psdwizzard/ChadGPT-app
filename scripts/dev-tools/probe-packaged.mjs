// Probe the installed executable, with an empty profile and no access to a dev UI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron } from 'playwright';

const executablePath = path.resolve(process.argv[2]);
const userData = await mkdtemp(path.join(os.tmpdir(), 'chadgpt-smoke-'));
const env = { ...process.env, GITSCRIBE_USER_DATA: userData };
delete env.GITSCRIBE_DEV_URL;

try {
  const app = await electron.launch({ executablePath, cwd: path.dirname(executablePath), env, timeout: 60_000 });
  const child = app.process();
  // IPC and shutdown can hang independently of Playwright's locator timeouts.
  const watchdog = setTimeout(() => {
    console.error('ChadGPT did not finish its launch and voice checks in four minutes.');
    process.exitCode = 1;
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  }, 240_000);
  try {
    const page = await app.firstWindow({ timeout: 45_000 });
    await page.waitForURL(/^app:\/\/ui\//);
    await page.getByRole('heading', { name: /Chad/i }).waitFor();
    await page.getByRole('button', { name: 'Choose a brain' }).waitFor();
    const window = await app.browserWindow(page);
    assert.ok(await window.evaluate(win => win.isVisible() && !win.isMinimized()), 'Main window is hidden');
    assert.ok(await app.evaluate(({ app }) => app.isPackaged && app.getName() === 'ChadGPT'), 'Wrong app identity');
    console.log('Installed ChadGPT window and first-run UI are visible.');

    // Also exercise the packaged preload and the main process's resource resolution.
    const status = await page.evaluate(() => window.gitscribe.invoke('startVoice'));
    assert.equal(status.state, 'ready', status.message);
    assert.equal(status.canClone, true, 'The voice engine did not load the cloning model');
    console.log('The installed app started its voice engine.');
  } finally {
    try { await app.close(); } finally { clearTimeout(watchdog); }
  }
} finally {
  await rm(userData, { recursive: true, force: true, maxRetries: 5 });
}
