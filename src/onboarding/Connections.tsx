import { useEffect, useState } from 'react';
import type { DeviceCode, FalStatus, GitHubStatus } from '../../core/contract';
import { api } from '../app/api';
import type { Setup } from './progress';

export function Backup({ save, run, busy, error }: Setup) {
  const [status, setStatus] = useState<GitHubStatus>();
  const [code, setCode] = useState<DeviceCode>();
  const [copied, setCopied] = useState('');
  const [started, setStarted] = useState(false);
  const check = () => run('Checking GitHub…', async () => setStatus(await api.githubStatus()));
  useEffect(() => { void check(); }, []);

  function start() {
    setStarted(true);
    setCopied('');
    setCode(undefined);
    void run('Getting a GitHub code…', async () => {
      try { setCode(await api.startGitHubSignIn()); }
      catch (e) { setStarted(false); throw e; }
    });
  }

  function signIn() {
    void run('Finish signing in on GitHub, then come back here.', async active => {
      try {
        const result = await api.finishGitHubSignIn();
        if (!active()) return;
        if (!result.signedIn) throw new Error('Get a new code and try again.');
        setStatus(result);
      } finally {
        setStarted(false);
        setCode(undefined);
      }
    });
  }

  const reuse = () => run('Checking your GitHub login…', async active => {
    const result = await api.useExistingGitHub();
    if (active()) setStatus(result);
  });

  function skip() {
    void run('Skipping…', async () => {
      if (started) await api.signOutGitHub();
      save({ step: 'fal', backup: false });
    });
  }

  return <>
    <p>Keep a private copy of your first story and its chats on GitHub. Your story stays on this computer too.</p>
    {status?.existing && !code && <p className="setup-notice">This computer is already signed in to GitHub as {status.existing}. Using a different account here may sign {status.existing} out of other tools.</p>}
    {code && <div className="setup-code">
      <p>Copy this code, then enter it on GitHub.</p>
      <div><strong>{code.userCode}</strong>
        <button className="setup-link" onClick={() => void navigator.clipboard.writeText(code.userCode)
          .then(() => setCopied('Copied'), () => setCopied('Select the code to copy it.'))}>{copied || 'Copy code'}</button>
      </div>
    </div>}
    {status?.signedIn && <p className="setup-status">Signed in{status.login && ` as ${status.login}`}.</p>}
    <div className="setup-actions">
      {!busy && (!status && error ? <button className="setup-primary" onClick={check}>Try again</button>
        : status?.signedIn ? <button className="setup-primary" onClick={() => save({ step: 'fal', backup: true })}>Use private backup</button>
        : code ? <><button className="setup-primary" onClick={signIn}>Open GitHub</button><button className="setup-link" onClick={start}>New code</button></>
        : status?.existing ? <><button className="setup-primary" onClick={reuse}>Use {status.existing}</button><button className="setup-link" onClick={start}>Use a different account</button></>
        : <button className="setup-primary" onClick={start}>Get GitHub code</button>)}
      <button className="setup-link" onClick={skip}>Skip backup</button>
    </div>
    {!busy && !started && <button className="setup-link setup-back" onClick={() => save({ step: 'brain' })}>Back</button>}
  </>;
}

export function Media({ run, save, busy, error }: Setup) {
  const [status, setStatus] = useState<FalStatus>();
  const check = () => run('Checking fal…', async () => setStatus(await api.falStatus()));
  useEffect(() => { void check(); }, []);

  function connect() {
    void run('Sign in to fal in your browser, then come back here.', async active => {
      const result = await api.connectFal();
      if (!active()) return;
      if (!result.connected) throw new Error('Sign-in didn’t finish. Try again or skip fal.');
      setStatus(result);
    });
  }

  return <>
    <p>Connect fal to make pictures, video and sound in chat. Some requests cost money. Chad asks before spending, unless you tell him to always go ahead.</p>
    {status?.connected && <p className="setup-status">Connected to fal{status.account && ` as ${status.account}`}.</p>}
    <div className="setup-actions">
      {status?.connected ? <button className="setup-primary" onClick={() => save({ step: 'voice' })}>Choose a voice</button> : <>
        {!busy && (!status && error ? <button className="setup-primary" onClick={check}>Try again</button>
          : <button className="setup-primary" onClick={connect}>Connect fal</button>)}
        <button className="setup-link" onClick={() => save({ step: 'voice' })}>Skip fal</button>
      </>}
    </div>
  </>;
}
