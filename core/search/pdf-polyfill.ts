/**
 * pdf.js (used by pdf-parse for the text of attachments) makes a DOMMatrix while its canvas module
 * loads, and on Lambda's Node there is no DOMMatrix, ImageData or Path2D. Text extraction never
 * draws, so inert stand-ins are enough. This module must be imported before pdf-parse.
 */
type Matrix = { a: number; b: number; c: number; d: number; e: number; f: number };

class DomMatrixStub implements Matrix {
  a = 1;
  b = 0;
  c = 0;
  d = 1;
  e = 0;
  f = 0;
  constructor(init?: number[] | Matrix | string) {
    if (Array.isArray(init) && init.length >= 6) [this.a, this.b, this.c, this.d, this.e, this.f] = init as [number, number, number, number, number, number];
    else if (init && typeof init === 'object') Object.assign(this, init);
  }
  multiply(): DomMatrixStub {
    return new DomMatrixStub(this);
  }
  preMultiplySelf(): this {
    return this;
  }
  multiplySelf(): this {
    return this;
  }
  translate(): DomMatrixStub {
    return new DomMatrixStub(this);
  }
  translateSelf(): this {
    return this;
  }
  scale(): DomMatrixStub {
    return new DomMatrixStub(this);
  }
  scaleSelf(): this {
    return this;
  }
  invertSelf(): this {
    return this;
  }
  inverse(): DomMatrixStub {
    return new DomMatrixStub(this);
  }
  transformPoint(p: { x: number; y: number }): { x: number; y: number } {
    return { x: this.a * p.x + this.c * p.y + this.e, y: this.b * p.x + this.d * p.y + this.f };
  }
}

class ImageDataStub {
  readonly data: Uint8ClampedArray;
  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Uint8ClampedArray(0);
  }
}

class Path2DStub {
  addPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  closePath(): void {}
  bezierCurveTo(): void {}
  quadraticCurveTo(): void {}
  rect(): void {}
}

const g = globalThis as Record<string, unknown>;
g.DOMMatrix ??= DomMatrixStub;
g.ImageData ??= ImageDataStub;
g.Path2D ??= Path2DStub;

export {};
