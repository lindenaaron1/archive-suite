import { useState } from 'react';
import { ConfirmModal } from '../ui';
import type { ConnectionView } from '../../../core/client/types.js';
import { ApiError, del } from '../lib/api';
import { useWork } from '../lib/hooks';

/** Asks before a connection goes. If something still waits for it, the archive says what, and the person decides again. */
export function RemoveConnection({ c, onClose, onRemoved }: { readonly c: Pick<ConnectionView, 'id' | 'name'>; readonly onClose: () => void; readonly onRemoved: () => void }) {
  const { busy, run } = useWork();
  const [waiting, setWaiting] = useState<string | null>(null);
  const remove = (): void => {
    void run('remove', async () => { await del(`/api/connections/${encodeURIComponent(c.id)}${waiting ? '?lose=waiting' : ''}`); onRemoved(); return 'Removed. Its copies stay in the archive.'; },
      (e) => { if (!(e instanceof ApiError && e.waiting)) return false; setWaiting(e.message); return true; });
  };
  return waiting
    ? <ConfirmModal key="waiting" title="Something still waits" confirmLabel="Remove and lose them" destructive startOnCancel busy={busy !== null} onCancel={onClose} onConfirm={remove}><p role="alert">{waiting}</p></ConfirmModal>
    : <ConfirmModal key="first" title={`Remove ${c.name}?`} confirmLabel="Remove" destructive startOnCancel busy={busy !== null} onCancel={onClose} onConfirm={remove}><p>The program forgets the connection and its keys, and copies nothing new. Everything that was copied stays in the archive.</p></ConfirmModal>;
}
