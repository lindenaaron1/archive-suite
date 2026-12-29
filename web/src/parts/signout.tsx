import { useEffect, useState, type ReactNode } from 'react';
import { ConfirmModal } from '../ui';
import { useSession } from '../lib/session';
import { useUploading } from './uploading';

/** Signs out. While an upload is on its way it asks first, because signing out stops it. Nothing is kept behind the question. */
export function useSignOut(): { readonly press: () => void; readonly question: ReactNode } {
  const { signOut } = useSession();
  const { open, cancel, hold, goOn, keeping } = useUploading();
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (!open) setAsk(false); }, [open]);
  return {
    press: () => { if (open) { hold(); setAsk(true); } else void signOut(); },
    question: ask ? <ConfirmModal title="Stop the upload and sign out?" confirmLabel="Sign out" startOnCancel onCancel={() => { setAsk(false); goOn(); }} onConfirm={() => { setAsk(false); cancel(); void signOut(); }}><p>{keeping ? 'The archive is taking up your files at this moment. If you sign out now, look afterwards whether they were kept.' : 'Your upload isn\'t finished. If you sign out now, nothing of it is kept.'}</p></ConfirmModal> : null,
  };
}
