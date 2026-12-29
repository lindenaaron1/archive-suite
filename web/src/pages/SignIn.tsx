import QRCode from 'qrcode';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Button, Checkbox, Input, isEmail } from '../ui';
import { guideAt } from '../lib/links';
import { signInWords, useSession } from '../lib/session';
import { Copy } from '../parts/copy';
import { Fault, Out } from '../parts/states';

/** The frame of the pages before the sign-in. */
export function Gate({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <div className="as-gate"><main>
      <div className="as-gate-logo"><img src="/logo.svg" alt="" />Archive Suite</div>
      <section className="as-gate-card"><h1>{title}</h1>{children}</section>
    </main></div>
  );
}

const LEAST = 12;
/** What is wrong with a new password, before it is sent. */
export function passwordProblem(password: string, again: string): string | null {
  if (password.length < LEAST) return `Use at least ${LEAST} characters.`;
  return password === again ? null : 'The two passwords are not the same.';
}

function Setup({ uri, secret }: { readonly uri: string; readonly secret: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  useEffect(() => { let on = true; QRCode.toString(uri, { type: 'svg', errorCorrectionLevel: 'M', margin: 2 }).then((s) => { if (on) setSvg(s); }, () => undefined); return () => { on = false; }; }, [uri]);
  return (
    <>
      <p>Install an authenticator app on your phone, for example Google Authenticator or Microsoft Authenticator. Add an account there and scan this code.</p>
      {svg ? <img className="as-qr" src={`data:image/svg+xml;utf8,${encodeURIComponent(svg)}`} alt="Code for the authenticator app" /> : null}
      <p>If you can't scan it, type this key into the app:</p>
      <Copy value={secret} label="Key for the authenticator app" />
    </>
  );
}

export function SignInPage() {
  const { config, step, ended, stay, setStay, ask, restart } = useSession();
  const local = config.mode === 'local';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [forgot, setForgot] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The page below gets its own title back.
  useEffect(() => { const before = document.title; document.title = 'Sign in | Archive Suite'; return () => { document.title = before; }; }, []);
  useEffect(() => { setPassword(''); setAgain(''); setCode(''); setError(null); }, [step.ask, forgot]);

  const send = (what: Parameters<typeof ask>[0], after?: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    ask(what).then(() => after?.(), (e: unknown) => setError(signInWords(e))).finally(() => setBusy(false));
  };
  const form = (go: () => void) => (e: FormEvent): void => { e.preventDefault(); go(); };
  const withNew = (use: (p: string) => void) => (): void => { const wrong = passwordProblem(password, again); if (wrong) setError(wrong); else use(password); };
  const fault = error ? <Fault text={error} /> : null;
  const newPassword = (
    <>
      <Input type="password" name="new-password" autoComplete="new-password" label="New password" value={password} onChange={setPassword} required hint={`At least ${LEAST} characters${local ? '' : ', with small and capital letters and a digit'}.`} />
      <Input type="password" name="new-password-again" autoComplete="new-password" label="The same password again" value={again} onChange={setAgain} required />
    </>
  );
  const codeBox = <Input label="Code from the app" name="one-time-code" autoComplete="one-time-code" inputMode="tel" maxLength={7} value={code} onChange={setCode} required autoFocus hint="Six digits. The app shows a new code every 30 seconds." />;
  const back = <Button variant="base" onClick={() => { setForgot(false); setDone(null); restart(); }}>Back to the sign-in</Button>;
  const press = (label: string): ReactNode => <Button type="submit" variant="brand" size="large" stretch disabled={busy}>{busy ? 'One moment' : label}</Button>;

  switch (step.ask) {
    case 'first-password':
      return <Gate title="Choose a password"><form className="as-form" onSubmit={form(withNew((p) => send((s) => s.newPassword(p))))}>
        <p>This is the local mode, for trying the program out on this computer. Everything stays in one folder here.</p>{fault}{newPassword}{press('Save and go on')}
      </form></Gate>;
    case 'new-password':
      return <Gate title="Choose your own password"><form className="as-form" onSubmit={form(withNew((p) => send((s) => s.newPassword(p))))}>
        <p>The password from the e-mail works only once.</p>{fault}{newPassword}{press('Save and go on')}{back}
      </form></Gate>;
    case 'setup-code':
      return <Gate title="Set up the authenticator app"><form className="as-form" onSubmit={form(() => send((s) => s.code(code)))}>
        <Setup uri={step.uri} secret={step.key} />{fault}{codeBox}{press('Go on')}{back}
      </form></Gate>;
    case 'code':
      return <Gate title="Enter the code"><form className="as-form" onSubmit={form(() => send((s) => s.code(code)))}>
        <p>Open the authenticator app on your phone.</p>{fault}{codeBox}{press('Sign in')}{back}
        <p className="as-weak as-small">Lost the app? <Out href={guideAt('AWS-GUIDE')}>The AWS guide</Out> tells how to set up a new sign-in.</p>
      </form></Gate>;
    case 'reset-code':
      return <Gate title="Set a new password"><form className="as-form" onSubmit={form(withNew((p) => send((s) => s.reset({ code, password: p }), () => { setForgot(false); setDone('The new password is saved. Sign in with it.'); })))}>
        <p>A code was sent to {email || 'your e-mail address'}, if it belongs to this archive.</p>{fault}
        <Input label="Code from the e-mail" name="one-time-code" autoComplete="one-time-code" value={code} onChange={setCode} required autoFocus />{newPassword}{press('Save the new password')}{back}
      </form></Gate>;
    default:
      if (forgot) return <Gate title="Forgot password"><form className="as-form" onSubmit={form(() => (isEmail(email) ? send((s) => s.forgot(email)) : setError('Enter your e-mail address.')))}>
        <p>Enter the e-mail address of this archive's owner. You get a code for a new password.</p>{fault}
        <Input type="email" name="email" label="E-mail" value={email} onChange={setEmail} autoComplete="username" required autoFocus />{press('Send the code')}{back}
      </form></Gate>;
      return <Gate title="Sign in"><form className="as-form" onSubmit={form(() => send((s) => s.password({ email, password })))}>
        {ended && !error ? <p>Your sign-in has ended. Sign in again to go on where you were.</p> : null}{done && !error ? <p role="status">{done}</p> : null}{fault}
        {local ? null : <Input type="email" name="email" autoComplete="username" label="E-mail" value={email} onChange={setEmail} required autoFocus />}
        <Input type="password" name="current-password" autoComplete="current-password" label="Password" value={password} onChange={setPassword} required autoFocus={local} />
        <Checkbox label="Stay signed in on this device" checked={stay} onChange={setStay} />
        {press('Sign in')}
        {local ? <p className="as-weak as-small">Forgot it? The local mode can't send e-mail. To start again, delete its folder. Everything that was kept in it is then gone.</p> : <Button variant="base" onClick={() => setForgot(true)}>Forgot password</Button>}
      </form></Gate>;
  }
}
