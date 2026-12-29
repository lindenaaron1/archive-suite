/** Joins pictures of the same width below each other into one PNG, a strip at a time. */
import { crc32, createDeflate } from 'node:zlib';
import { PNG } from 'pngjs';

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return out;
}

export async function joinPng(strips: AsyncIterable<Uint8Array>): Promise<{ data: Buffer; width: number; height: number }> {
  const z = createDeflate({ level: 6 });
  const packed: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    z.on('data', (d: Buffer) => packed.push(d));
    z.on('end', resolve);
    z.on('error', reject);
  });
  let width = 0;
  let height = 0;
  for await (const s of strips) {
    const p = PNG.sync.read(Buffer.from(s));
    width ||= p.width;
    if (p.width !== width) throw new Error('The strips have different widths.');
    const rows = Buffer.alloc(p.height * (1 + width * 3));
    let o = 0;
    for (let y = 0; y < p.height; y++) {
      rows[o++] = 0;
      for (let x = 0, i = y * width * 4; x < width; x++, i += 4) {
        rows[o++] = p.data[i];
        rows[o++] = p.data[i + 1];
        rows[o++] = p.data[i + 2];
      }
    }
    height += p.height;
    if (!z.write(rows)) await new Promise<void>((r) => z.once('drain', () => r()));
  }
  z.end();
  await done;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return { data: Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', Buffer.concat(packed)), chunk('IEND', Buffer.alloc(0))]), width, height };
}
