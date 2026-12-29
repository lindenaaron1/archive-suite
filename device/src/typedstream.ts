/**
 * The words inside an `attributedBody`. Newer systems leave the `text` column of a message empty and keep the words only
 * in this column, as an archived attributed string in the old "typedstream" form: a header, the names of the classes, and
 * then the string itself as a run of bytes marked with the type "+".
 *
 * Numbers in this form are one byte, or the byte 0x81 and two bytes, or 0x82 and four bytes. A new name is announced by
 * 0x84 and written as its length and its bytes.
 */

/** 0x84 (something new), a name of length 1, "+": the type of a run of bytes. The first one stands before the words. */
const BYTES_TYPE = Buffer.from([0x84, 0x01, 0x2b]);

export function textOfTypedStream(data: Uint8Array | null | undefined): string | undefined {
  if (!data || data.length < 16) return undefined;
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // Version 4, then the name of the form with its length 11. The order of its letters tells the order of bytes in numbers.
  if (b[0] !== 4 || b[1] !== 11) return undefined;
  const name = b.subarray(2, 13).toString('latin1');
  if (name !== 'streamtyped' && name !== 'typedstream') return undefined;
  const little = name === 'streamtyped';

  for (let at = b.indexOf(BYTES_TYPE, 13); at >= 0; at = b.indexOf(BYTES_TYPE, at + 1)) {
    let p = at + BYTES_TYPE.length;
    if (p >= b.length) return undefined;
    let length = b[p++];
    if (length === 0x81) {
      if (p + 2 > b.length) continue;
      length = little ? b.readUInt16LE(p) : b.readUInt16BE(p);
      p += 2;
    } else if (length === 0x82) {
      if (p + 4 > b.length) continue;
      length = little ? b.readUInt32LE(p) : b.readUInt32BE(p);
      p += 4;
    } else if (length > 0x7f) continue;
    if (p + length > b.length) continue;
    return b.subarray(p, p + length).toString('utf8');
  }
  return undefined;
}

/** The mark that stands in the words where a picture or file belongs. */
const PLACE_OF_A_FILE = /\uFFFC/g;

/** The words of a message as a person reads them: the marks for files taken out, nothing else changed. */
export function readable(text: string | null | undefined): string | undefined {
  if (typeof text !== 'string') return undefined;
  const t = text.replace(PLACE_OF_A_FILE, '');
  return t.trim() === '' ? undefined : t;
}
