// Everything set up during onboarding, changeable later: brains, backup, fal and the clipper.
import { useEffect, useState, type ReactNode } from 'react';
import type { BrainId, BrainStatus, ChadPrefs, ClipperStatus, DeviceCode, FalStatus, GitHubStatus } from '../../core/contract';
import { api } from '../app/api';
import { useStore } from '../app/store';
import { Icon } from './Icon';
import { OrganizerModel } from './Filing';
import { connectBackup } from './openProject';

/** Signing in to GitHub: reuse this computer's login, or enter a code in the browser. */
export function GitHubSignIn({ github, code, setCode, setGithub, busy, act }: {
  github: GitHubStatus; code?: DeviceCode; setCode: (code?: DeviceCode) => void; setGithub: (status: GitHubStatus) => void;
  busy: string; act: (label: string, action: () => Promise<void>) => Promise<void>;
}) {
  if (code) return <button className="btn primary" disabled={!!busy} onClick={() => void act('github', async () => {
    try { setGithub(await api.finishGitHubSignIn()); } finally { setCode(undefined); }
  })}>{busy === 'github' ? 'Waiting…' : 'Open GitHub'}</button>;
  return <>
    {github.existing && <button className="btn" disabled={!!busy} onClick={() => void act('github', async () => setGithub(await api.useExistingGitHub()))}>Use {github.existing}</button>}
    <button className="btn" disabled={!!busy} onClick={() => void act('github', async () => setCode(await api.startGitHubSignIn()))}>{github.existing ? 'Other account' : 'Sign in'}</button>
  </>;
}

const brainNames: Record<BrainId, string> = { chatgpt: 'ChatGPT', claude: 'Claude' };

function Row({ title, detail, children }: { title: string; detail: ReactNode; children?: ReactNode }) {
  return <div className="account-row">
    <div><strong>{title}</strong><p>{detail}</p></div>
    <div className="account-actions">{children}</div>
  </div>;
}

export function Accounts({ close }: { close: () => void }) {
  const project = useStore((s) => s.project)!;
  const sync = useStore((s) => s.sync);
  const [brains, setBrains] = useState<BrainStatus[]>();
  const [github, setGithub] = useState<GitHubStatus>();
  const [code, setCode] = useState<DeviceCode>();
  const [fal, setFal] = useState<FalStatus>();
  const [freely, setFreely] = useState<ChadPrefs['spendFreely']>();
  const [clipper, setClipper] = useState<ClipperStatus>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    // Each row loads by itself: a slow or offline service must not blank the others.
    const load = <T,>(request: Promise<T>, set: (value: T) => void) =>
      void request.then((value) => { if (active) set(value); }, (e: Error) => { if (active) setError(e.message); });
    load(api.brainStatus(), setBrains);
    load(api.githubStatus(), setGithub);
    load(api.falStatus(), setFal);
    load(api.getPrefs(), (prefs) => setFreely(prefs.spendFreely));
    load(api.clipperStatus(), setClipper);
    return () => { active = false; };
  }, []);

  async function act(label: string, action: () => Promise<void>) {
    setBusy(label);
    setError('');
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(''); }
  }
  const replaceBrain = (next: BrainStatus) => setBrains((all) => all?.map((b) => b.id === next.id ? next : b));

  async function backUp() {
    if (!project.remote) await connectBackup(project.settings.name);
    await useStore.getState().runSync();
  }

  const backupDetail = !github ? 'Checking…'
    : code ? <>Enter <b className="account-code">{code.userCode}</b> on GitHub, then come back here.</>
    : !github.signedIn ? 'Off. Your story is only on this computer.'
    : !project.remote ? `Signed in${github.login ? ` as ${github.login}` : ''}. This story isn’t backed up yet.`
    : sync.state === 'error' || sync.state === 'offline' ? sync.message
    : 'On. ChadGPT backs up this story by itself every few minutes and when you close it.';

  return <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }} onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
    <div role="dialog" aria-label="Accounts and backup" className="modal accounts-dialog">
      <div className="body">
        <div className="voice-title"><strong>Accounts and backup</strong><button autoFocus className="icon-btn" title="Close" onClick={close}><Icon name="close" /></button></div>

        {(['chatgpt', 'claude'] as const).map((id) => {
          const brain = brains?.find((b) => b.id === id);
          const working = busy === id;
          return <Row key={id} title={brainNames[id]} detail={working ? 'Finish signing in in your browser, then come back here.'
            : !brain ? 'Checking…' : brain.signedIn ? `Signed in${brain.account ? ` as ${brain.account}` : ''}.` : 'Not signed in.'}>
            {working ? <button className="btn" onClick={() => void api.cancelSignIn(id)}>Cancel</button>
              : brain?.signedIn ? <button className="btn" disabled={!!busy} onClick={() => void act('out', async () => replaceBrain(await api.signOutBrain(id)))}>Sign out</button>
              : <button className="btn" disabled={!!busy || !brain} onClick={() => void act(id, async () => {
                const ready = await api.installBrain(id);
                replaceBrain(ready.signedIn ? ready : await api.signInBrain(id));
              })}>Sign in</button>}
          </Row>;
        })}

        <Row title="Organizer" detail="Files people, places and events in the background while you and Chad write.">
          {brains && <OrganizerModel brains={brains.filter((b) => b.signedIn).map((b) => b.id)} onError={setError} />}
        </Row>

        <Row title="GitHub backup" detail={backupDetail}>
          {github && !github.signedIn ? <GitHubSignIn {...{ github, code, setCode, setGithub, busy, act }} />
            : github && <>
              <button className="btn" disabled={!!busy || sync.state === 'syncing'} onClick={() => void act('backup', backUp)}>{busy === 'backup' ? 'Backing up…' : project.remote ? 'Back up now' : 'Back up this story'}</button>
              <button className="btn ghost" disabled={!!busy} onClick={() => void act('github', async () => setGithub(await api.signOutGitHub()))}>Sign out</button>
            </>}
        </Row>

        <Row title="fal" detail={!fal ? 'Checking…' : fal.connected ? `Connected. Chad can make pictures, video and sound, and ${freely === 'all' ? 'spends without asking in every chat' : freely?.length ? 'asks before spending, except in chats you’ve always allowed' : 'asks before spending'}.` : 'Connect to make pictures, video and sound in chat.'}>
          {fal?.connected && !!freely?.length && <button className="btn" disabled={!!busy} onClick={() => void act('ask', async () => setFreely((await api.setPrefs({ spendFreely: undefined })).spendFreely))}>Always ask</button>}
          {fal && <button className="btn" disabled={!!busy} onClick={() => void act('fal', async () => {
            setFal(await (fal.connected ? api.disconnectFal() : api.connectFal()));
            setFreely((await api.getPrefs()).spendFreely);
          })}>
            {busy === 'fal' ? 'Waiting…' : fal.connected ? 'Disconnect' : 'Connect'}</button>}
        </Row>

        <Row title="Browser clipper" detail={!clipper ? 'Checking…'
          : !clipper.running ? 'Another program is using its connection. Restart ChadGPT to try again.'
          : clipper.paired ? 'Paired. Clips land in Research.'
          : <>Your pairing code is <b className="account-code">{clipper.pairingCode}</b></>}>
          {clipper?.paired && <button className="btn" disabled={!!busy} onClick={() => void act('clip', async () => setClipper(await api.resetClipperPairing()))}>Unpair</button>}
          <button className="btn" onClick={() => void act('clip', () => api.revealExtension())}>Show folder</button>
        </Row>
        {clipper && !clipper.paired && <ol className="steps">
          <li>In Chrome or Edge, open <b>chrome://extensions</b> and turn on <b>Developer mode</b>.</li>
          <li>Choose <b>Load unpacked</b>, then pick the clipper folder from <b>Show folder</b>.</li>
          <li>Click the ChadGPT icon in the browser and type the pairing code.</li>
        </ol>}
        {error && <p role="alert" className="account-error">{error}</p>}
      </div>
    </div>
  </div>;
}
