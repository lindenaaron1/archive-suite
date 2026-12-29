/** The long picture, drawn screen by screen. Only one part of it is in memory at a time. */
import { pictureNames, pieces, rowsPerPicture } from './join.js';

export interface Drawn {
  readonly name: string;
  readonly data: Blob;
}

const png = (c: OffscreenCanvas) => c.convertToBlob({ type: 'image/png' });

export class LongPicture {
  private readonly most: number;
  private readonly ready: Blob[] = [];
  private canvas: OffscreenCanvas | undefined;
  /** Rows so far, in all pictures. */
  rows = 0;

  constructor(readonly width: number) {
    this.most = rowsPerPicture(width);
  }

  /** Adds the rows from `top` to `top + rows` of a screen, between `left` and `left + width`. What is beside them stays white. */
  async add(screen: ImageBitmap, left: number, width: number, top: number, rows: number): Promise<void> {
    for (const p of pieces(this.rows, rows, this.most)) {
      if (!this.canvas) {
        this.canvas = new OffscreenCanvas(this.width, this.most);
        const c = this.pen(this.canvas);
        c.fillStyle = '#ffffff';
        c.fillRect(0, 0, this.width, this.most);
      }
      this.pen(this.canvas).drawImage(screen, left, top + p.from, width, p.rows, left, p.to, width, p.rows);
      if (p.to + p.rows === this.most) {
        this.ready.push(await png(this.canvas));
        this.canvas = undefined;
      }
    }
    this.rows += rows;
  }

  private pen(c: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
    const pen = c.getContext('2d', { alpha: false });
    if (!pen) throw new Error('There is not enough memory for the picture.');
    pen.imageSmoothingEnabled = false;
    return pen;
  }

  async finish(): Promise<Drawn[]> {
    const rest = this.rows % this.most;
    if (this.canvas && rest) {
      const last = new OffscreenCanvas(this.width, rest);
      this.pen(last).drawImage(this.canvas, 0, 0);
      this.canvas = undefined;
      this.ready.push(await png(last));
    }
    const names = pictureNames(this.ready.length);
    return this.ready.map((data, i) => ({ name: names[i], data }));
  }
}
