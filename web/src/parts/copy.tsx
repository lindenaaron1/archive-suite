import { useEffect, useState } from 'react';
import { Button } from '../ui';

/** A value with a Copy button. */
export function Copy({ value, label, area = false, named = false }: { readonly value: string; readonly label: string; readonly area?: boolean; /** Shows the label above the value. */ readonly named?: boolean }) {
  const [said, setSaid] = useState<'copied' | 'no' | null>(null);
  useEffect(() => { if (!said) return; const t = setTimeout(() => setSaid(null), 4000); return () => clearTimeout(t); }, [said]);
  const copy = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(value); setSaid('copied'); } catch { setSaid('no'); }
  };
  const box = (
    <div className="as-copy">
      <code className={area ? 'as-copy-value as-copy-long' : 'as-copy-value'} aria-label={label} tabIndex={0} onFocus={(e) => window.getSelection()?.selectAllChildren(e.currentTarget)}>{value}</code>
      <Button icon="utility:copy" onClick={() => void copy()} aria-label={`Copy: ${label}`}>{said === 'copied' ? 'Copied' : 'Copy'}</Button>
      {said === 'no' ? <span className="as-weak as-small" role="status">The browser didn't allow it. Mark the text and copy it.</span> : null}
    </div>
  );
  return named ? <div className="as-named"><span className="as-label">{label}</span>{box}</div> : box;
}
