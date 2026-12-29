/**
 * The words of the JSON files that Zoom's archiving makes: the full chat and the transcript.
 * https://developers.zoom.us/docs/api/references/archived-json-schema/ shows the chat: names and messages are in base64.
 * Zoom doesn't show the form of the transcript, so the usual names are looked for first, and then every value with words.
 */
type Row = Readonly<Record<string, unknown>>;
const isRow = (x: unknown): x is Row => typeof x === 'object' && x !== null && !Array.isArray(x);
const word = (x: unknown): string => (typeof x === 'string' ? x.trim() : '');
/** So deep a file may be nested. */
const DEEPEST = 50;

/** The text behind base64, or the text itself if it isn't base64 of a text. */
function plain(x: unknown): string {
  const s = word(x);
  if (!s || s.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return s;
  const text = Buffer.from(s, 'base64').toString('utf8');
  return /[\uFFFD\u0000-\u0008\u000E-\u001F]/.test(text) ? s : text.trim();
}

function parsed(file: string): unknown {
  const text = file.replace(/^\uFEFF/, '').trim();
  // The reference calls the whole chat file base64 too.
  try {
    return JSON.parse(/^[[{]/.test(text) ? text : Buffer.from(text, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** One line for each message, in the form of Zoom's own chat file. */
function chatLine(m: Row): string {
  const type = Number(m.msg_type);
  const from = plain(m.s_name) || plain(m.s_email) || 'somebody';
  const to = plain(m.r_name) || plain(m.r_email) || 'Everyone';
  const said = type === 5 ? '' : plain(m.msg_content);
  const files = (Array.isArray(m.files) ? m.files : []).map((f) => (isRow(f) ? word(f.fileName) : '')).filter(Boolean);
  const note = type === 3 ? '(deleted a message)' : type === 5 ? '(raised a hand or gave another sign)' : type === 6 ? '(edited)' : '';
  return `${word(m.e_time)} From ${from} to ${to}: ${[note, said, ...files].filter(Boolean).join(' ')}`.trim();
}

function spoken(x: unknown, lines: string[], every: boolean, deep = 0): void {
  if (deep > DEEPEST) return;
  if (Array.isArray(x)) for (const y of x) spoken(y, lines, every, deep + 1);
  else if (isRow(x)) {
    const text = word(x.text) || word(x.content) || word(x.transcript);
    if (text && !every) {
      const person = [x, ...(Array.isArray(x.users) ? x.users : [x.user])].filter(isRow).map((p) => word(p.username) || word(p.user_name) || word(p.speaker) || word(p.name)).find(Boolean);
      lines.push(person ? `${person}: ${text}` : text);
    } else for (const y of Object.values(x)) spoken(y, lines, every, deep + 1);
  } else if (every && typeof x === 'string' && /\p{L}{2}/u.test(x)) lines.push(x.trim());
}

/** Undefined when nothing in it can be read. The file itself is kept as it came in any case. */
export function wordsOfZoomJson(file: string): string | undefined {
  const all = parsed(file);
  if (all === undefined) return undefined;
  const lines: string[] = [];
  if (isRow(all) && Array.isArray(all.messages)) lines.push(...all.messages.filter(isRow).map(chatLine));
  else {
    spoken(all, lines, false);
    if (!lines.length) spoken(all, lines, true);
  }
  return lines.join('\n') || undefined;
}
