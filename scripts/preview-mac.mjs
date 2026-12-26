// Build ChadGPT.app for this Mac: node scripts/preview-mac.mjs
// Signed with the same Apple certificate every time. macOS ties saved sign-ins to the signature,
// so an app signed differently on each build asks for the login password again.
import { execFileSync, spawnSync } from 'node:child_process';

const app = 'release/mac-arm64/ChadGPT.app';
const run = (file, ...args) => execFileSync(file, args, { stdio: 'inherit' });

if (spawnSync('pgrep', ['-f', `${app}/Contents/MacOS/ChadGPT`]).status === 0) throw new Error('Quit ChadGPT first.');
// A revoked certificate is still listed, but macOS refuses to open what it signed.
const identity = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
  .split('\n').find((line) => line.includes('"Apple Development:') && !line.includes('REVOKED'))?.match(/[0-9A-F]{40}/)?.[0];
run('npm', 'run', 'build');
run('npx', 'electron-builder', '--mac', 'dir', '--arm64', '--publish', 'never');
if (!identity) console.warn('No valid Apple Development certificate. macOS will ask for the password after each build.');
run('codesign', '--force', '--deep', '--sign', identity ?? '-', app);
run('codesign', '--verify', '--deep', app);
