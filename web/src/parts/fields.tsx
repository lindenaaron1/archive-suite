import { useRef, useState } from 'react';
import { Button, CheckboxToggle, Combobox, DatePicker, Input, RadioGroup, Section, Textarea } from '../ui';
import { isSecret, isSeldom, isShown, type Field, type Values } from '../lib/fields';

interface Props {
  readonly fields: readonly Field[];
  readonly values: Values;
  readonly onChange: (id: string, value: string) => void;
  readonly errors: Readonly<Record<string, string>>;
  /** Secrets that are saved already. They are never shown again. */
  readonly filled?: readonly string[];
  readonly dropped?: readonly string[];
  readonly onDrop?: (id: string, drop: boolean) => void;
}

const MOST_KEY = 200_000;
function OneField({ f, value, onChange, error, filled, dropped, onDrop }: { readonly f: Field; readonly value: string; readonly onChange: (v: string) => void; readonly error: string | null; readonly filled: boolean; readonly dropped: boolean; readonly onDrop?: (drop: boolean) => void }) {
  const file = useRef<HTMLInputElement | null>(null);
  const saved = filled && !dropped;
  const hint = isSecret(f) && filled ? (
    <span>{dropped ? 'It is deleted when you save. ' : 'Saved, and never shown again. Leave this empty to keep it. '}{f.optional && onDrop ? <Button variant="base" onClick={() => onDrop(!dropped)}>{dropped ? 'Keep it' : 'Delete the saved one'}</Button> : null}</span>
  ) : f.help;
  const base = { label: f.optional ? `${f.label} (optional)` : f.label, required: !f.optional && !saved, error, hint, ...(isSecret(f) && filled && f.help ? { helpText: f.help } : {}) };
  const example = f.example ? `Example: ${f.example}` : undefined;
  const choices = f.choices ?? [];
  switch (f.kind) {
    case 'yes-no':
      return <CheckboxToggle label={f.label} helpText={f.help} checked={value === 'yes'} onChange={(on) => onChange(on ? 'yes' : 'no')} onText="Yes" offText="No" />;
    case 'choice':
      return choices.length <= 4 ? <RadioGroup {...base} options={choices} value={value || null} onChange={onChange} /> : <Combobox {...base} options={choices} value={value || null} onChange={(v) => onChange(v ?? '')} searchable={choices.length > 8} />;
    case 'date':
      return <DatePicker {...base} value={value || null} onChange={(v) => onChange(v ?? '')} />;
    case 'list':
    case 'long-text':
      return <Textarea {...base} value={value} onChange={onChange} rows={f.kind === 'list' ? 3 : 5} placeholder={example} />;
    case 'secret-file':
      return (
        <div>
          <Textarea {...base} value={value} onChange={onChange} rows={3} placeholder={example ?? 'Paste it here, or take it from a file.'} />
          <input ref={file} type="file" hidden aria-label={`File for ${f.label}`} onChange={(e) => {
            const x = e.target.files?.[0];
            e.target.value = '';
            if (x && x.size <= MOST_KEY) void x.text().then(onChange, () => undefined);
          }} />
          <Button className="as-gap-top" icon="utility:upload" onClick={() => file.current?.click()}>Take it from a file</Button>
        </div>
      );
    case 'secret':
      return <Input {...base} type="password" value={value} onChange={onChange} placeholder={example} />;
    default:
      return <Input {...base} value={value} onChange={onChange} placeholder={example} />;
  }
}

export function Fields({ fields, values, onChange, errors, filled = [], dropped = [], onDrop }: Props) {
  const [open, setOpen] = useState<boolean | null>(null);
  const box = (f: Field) => (
    <OneField key={f.id} f={f} value={values[f.id] ?? ''} onChange={(v) => onChange(f.id, v)} error={errors[f.id] ?? null} filled={filled.includes(f.id)} dropped={dropped.includes(f.id)} onDrop={onDrop && ((drop) => onDrop(f.id, drop))} />
  );
  const shown = fields.filter((f) => isShown(f, values));
  const seldom = shown.filter((f) => isSeldom(f, fields));
  const wrong = seldom.some((f) => errors[f.id]);
  return (
    <>
      {shown.filter((f) => !seldom.includes(f)).map(box)}
      {seldom.length ? (
        <Section title={`${seldom.some((f) => f.id === 'pgpKey') ? 'If needed: PGP key, own' : 'If needed: own'} addresses, time zone`} open={wrong || (open ?? seldom.some((f) => filled.includes(f.id) || (values[f.id] ?? '').trim() !== ''))} onToggle={setOpen}>
          <div className="as-form">{seldom.map(box)}</div>
        </Section>
      ) : null}
    </>
  );
}
