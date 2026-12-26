import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { signMac } from './sign-mac.mjs';

// electron-builder only warns when an extraResources source is missing. Check the
// destination, before signing, so a partial checkout can't yield a broken installer.
export async function checkResources(dir, platform) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'clipper', 'manifest.json'), 'utf8'));
  if (manifest.manifest_version !== 3) throw new Error('The bundled ChadGPT clipper needs a Manifest V3 extension.');
  const voice = path.join(dir, 'voice');
  await access(path.join(voice, 'server.py'));
  await access(path.join(voice, 'model.safetensors'));
  await access(path.join(voice, 'tokenizer.json'));
  await access(path.join(voice, 'voices', 'bray.safetensors'));
  await access(path.join(voice, 'python', platform === 'win32' ? 'python.exe' : path.join('bin', 'python3.12')));
}

export default function config() {
  const { CSC_LINK, CSC_KEY_PASSWORD, APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID } = process.env;
  const sign = Boolean(CSC_LINK && CSC_KEY_PASSWORD);
  const notarize = Boolean(sign && APPLE_ID && APPLE_APP_SPECIFIC_PASSWORD && APPLE_TEAM_ID);

  return {
    appId: 'com.psdwizzard.chadgpt',
    productName: 'ChadGPT',
    directories: { output: 'release', buildResources: 'build' },
    artifactName: '${productName}-${version}-${os}-${arch}.${ext}',
    files: ['dist/**', 'dist-electron/*.cjs', 'package.json'],
    afterPack: ({ appOutDir, packager, electronPlatformName }) =>
      checkResources(packager.getResourcesDir(appOutDir), electronPlatformName),
    win: { target: [{ target: 'nsis', arch: ['x64'] }] },
    nsis: {
      oneClick: true,
      perMachine: false,
      packElevateHelper: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      runAfterFinish: true,
      differentialPackage: false,
    },
    mac: {
      target: [{ target: 'dmg', arch: ['arm64'] }],
      category: 'public.app-category.productivity',
      hardenedRuntime: true,
      entitlementsInherit: 'build/entitlements.mac.plist',
      // Don't discover a developer's personal keychain identity on an unsigned build.
      ...(sign ? { sign: signMac, forceCodeSigning: true, type: 'distribution' } : { identity: null }),
      notarize,
    },
  };
}
