import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface DOMMatrixInitLike {
  a?: number;
  b?: number;
  c?: number;
  d?: number;
  e?: number;
  f?: number;
  m11?: number;
  m12?: number;
  m21?: number;
  m22?: number;
  m41?: number;
  m42?: number;
}

export interface DOMPointInitLike {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

export interface DOMPointResult {
  x: number;
  y: number;
  z: number;
  w: number;
}

const isNumericSequence = (
  value: unknown
): value is number[] | Float32Array | Float64Array =>
  Array.isArray(value) || value instanceof Float32Array || value instanceof Float64Array;

/**
 * Polyfill liviano de DOMMatrix (afín 2D con aliases 4x4) para entornos
 * serverless Linux (Vercel) donde el binario nativo `@napi-rs/canvas` no está disponible.
 */
export class ServerlessDOMMatrix {
  a: number = 1;
  b: number = 0;
  c: number = 0;
  d: number = 1;
  e: number = 0;
  f: number = 0;
  is2D: boolean = true;

  m13: number = 0;
  m14: number = 0;
  m23: number = 0;
  m24: number = 0;
  m31: number = 0;
  m32: number = 0;
  m33: number = 1;
  m34: number = 0;
  m43: number = 0;
  m44: number = 1;

  constructor(init?: number[] | Float32Array | Float64Array | DOMMatrixInitLike) {
    if (!init) {
      return;
    }

    if (isNumericSequence(init)) {
      if (init.length === 6) {
        this.a = Number(init[0]);
        this.b = Number(init[1]);
        this.c = Number(init[2]);
        this.d = Number(init[3]);
        this.e = Number(init[4]);
        this.f = Number(init[5]);
      } else if (init.length === 16) {
        this.a = Number(init[0]);
        this.b = Number(init[1]);
        this.m13 = Number(init[2]);
        this.m14 = Number(init[3]);
        this.c = Number(init[4]);
        this.d = Number(init[5]);
        this.m23 = Number(init[6]);
        this.m24 = Number(init[7]);
        this.m31 = Number(init[8]);
        this.m32 = Number(init[9]);
        this.m33 = Number(init[10]);
        this.m34 = Number(init[11]);
        this.e = Number(init[12]);
        this.f = Number(init[13]);
        this.m43 = Number(init[14]);
        this.m44 = Number(init[15]);
      }
      return;
    }

    this.a = init.a ?? init.m11 ?? 1;
    this.b = init.b ?? init.m12 ?? 0;
    this.c = init.c ?? init.m21 ?? 0;
    this.d = init.d ?? init.m22 ?? 1;
    this.e = init.e ?? init.m41 ?? 0;
    this.f = init.f ?? init.m42 ?? 0;
  }

  get m11(): number {
    return this.a;
  }
  set m11(value: number) {
    this.a = value;
  }

  get m12(): number {
    return this.b;
  }
  set m12(value: number) {
    this.b = value;
  }

  get m21(): number {
    return this.c;
  }
  set m21(value: number) {
    this.c = value;
  }

  get m22(): number {
    return this.d;
  }
  set m22(value: number) {
    this.d = value;
  }

  get m41(): number {
    return this.e;
  }
  set m41(value: number) {
    this.e = value;
  }

  get m42(): number {
    return this.f;
  }
  set m42(value: number) {
    this.f = value;
  }

  get isIdentity(): boolean {
    return (
      this.is2D &&
      this.a === 1 &&
      this.b === 0 &&
      this.c === 0 &&
      this.d === 1 &&
      this.e === 0 &&
      this.f === 0
    );
  }

  clone(): ServerlessDOMMatrix {
    return new ServerlessDOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]);
  }

  multiplySelf(other?: DOMMatrixInitLike): this {
    const o = ServerlessDOMMatrix.fromMatrix(other);
    const na = this.a * o.a + this.c * o.b;
    const nb = this.b * o.a + this.d * o.b;
    const nc = this.a * o.c + this.c * o.d;
    const nd = this.b * o.c + this.d * o.d;
    const ne = this.a * o.e + this.c * o.f + this.e;
    const nf = this.b * o.e + this.d * o.f + this.f;

    this.a = na;
    this.b = nb;
    this.c = nc;
    this.d = nd;
    this.e = ne;
    this.f = nf;
    return this;
  }

  preMultiplySelf(other?: DOMMatrixInitLike): this {
    const o = ServerlessDOMMatrix.fromMatrix(other);
    const product = o.multiply(this);
    this.a = product.a;
    this.b = product.b;
    this.c = product.c;
    this.d = product.d;
    this.e = product.e;
    this.f = product.f;
    return this;
  }

  multiply(other?: DOMMatrixInitLike): ServerlessDOMMatrix {
    return this.clone().multiplySelf(other);
  }

  translateSelf(tx: number = 0, ty: number = 0, _tz: number = 0): this {
    return this.multiplySelf({ a: 1, b: 0, c: 0, d: 1, e: tx, f: ty });
  }

  translate(tx: number = 0, ty: number = 0, tz: number = 0): ServerlessDOMMatrix {
    return this.clone().translateSelf(tx, ty, tz);
  }

  scaleSelf(
    scaleX: number = 1,
    scaleY?: number,
    _scaleZ: number = 1,
    originX: number = 0,
    originY: number = 0,
    _originZ: number = 0
  ): this {
    const sy = scaleY ?? scaleX;
    if (originX !== 0 || originY !== 0) {
      this.translateSelf(originX, originY);
    }
    this.multiplySelf({ a: scaleX, b: 0, c: 0, d: sy, e: 0, f: 0 });
    if (originX !== 0 || originY !== 0) {
      this.translateSelf(-originX, -originY);
    }
    return this;
  }

  scale(
    scaleX: number = 1,
    scaleY?: number,
    scaleZ: number = 1,
    originX: number = 0,
    originY: number = 0,
    originZ: number = 0
  ): ServerlessDOMMatrix {
    return this.clone().scaleSelf(scaleX, scaleY, scaleZ, originX, originY, originZ);
  }

  rotateSelf(rotX: number = 0, rotY?: number, rotZ?: number): this {
    const angleDeg = rotY !== undefined && rotZ !== undefined ? rotZ : rotX;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return this.multiplySelf({ a: cos, b: sin, c: -sin, d: cos, e: 0, f: 0 });
  }

  rotate(rotX: number = 0, rotY?: number, rotZ?: number): ServerlessDOMMatrix {
    return this.clone().rotateSelf(rotX, rotY, rotZ);
  }

  invertSelf(): this {
    const det = this.a * this.d - this.b * this.c;
    if (!Number.isFinite(det) || det === 0) {
      this.a = Number.NaN;
      this.b = Number.NaN;
      this.c = Number.NaN;
      this.d = Number.NaN;
      this.e = Number.NaN;
      this.f = Number.NaN;
      this.is2D = false;
      return this;
    }

    const na = this.d / det;
    const nb = -this.b / det;
    const nc = -this.c / det;
    const nd = this.a / det;
    const ne = (this.c * this.f - this.d * this.e) / det;
    const nf = (this.b * this.e - this.a * this.f) / det;

    this.a = na;
    this.b = nb;
    this.c = nc;
    this.d = nd;
    this.e = ne;
    this.f = nf;
    return this;
  }

  inverse(): ServerlessDOMMatrix {
    return this.clone().invertSelf();
  }

  transformPoint(point?: DOMPointInitLike): DOMPointResult {
    const x = point?.x ?? 0;
    const y = point?.y ?? 0;
    const z = point?.z ?? 0;
    const w = point?.w ?? 1;
    return {
      x: this.a * x + this.c * y + this.e * w,
      y: this.b * x + this.d * y + this.f * w,
      z,
      w,
    };
  }

  toFloat32Array(): Float32Array {
    return new Float32Array([
      this.a,
      this.b,
      0,
      0,
      this.c,
      this.d,
      0,
      0,
      0,
      0,
      1,
      0,
      this.e,
      this.f,
      0,
      1,
    ]);
  }

  toFloat64Array(): Float64Array {
    return new Float64Array([
      this.a,
      this.b,
      0,
      0,
      this.c,
      this.d,
      0,
      0,
      0,
      0,
      1,
      0,
      this.e,
      this.f,
      0,
      1,
    ]);
  }

  static fromMatrix(other?: DOMMatrixInitLike): ServerlessDOMMatrix {
    return new ServerlessDOMMatrix(other);
  }

  static fromFloat32Array(arr: Float32Array): ServerlessDOMMatrix {
    return new ServerlessDOMMatrix(arr);
  }

  static fromFloat64Array(arr: Float64Array): ServerlessDOMMatrix {
    return new ServerlessDOMMatrix(arr);
  }
}

/**
 * Polyfill liviano no-op de Path2D para evitar ReferenceError en pdfjs-dist cuando solo extraemos texto.
 */
export class ServerlessPath2D {
  constructor(_path?: unknown) {}

  addPath(_path?: unknown, _transform?: DOMMatrixInitLike): void {}
  closePath(): void {}
  moveTo(_x: number, _y: number): void {}
  lineTo(_x: number, _y: number): void {}
  bezierCurveTo(
    _cp1x: number,
    _cp1y: number,
    _cp2x: number,
    _cp2y: number,
    _x: number,
    _y: number
  ): void {}
  quadraticCurveTo(_cpx: number, _cpy: number, _x: number, _y: number): void {}
  arc(
    _x: number,
    _y: number,
    _radius: number,
    _startAngle: number,
    _endAngle: number,
    _counterclockwise?: boolean
  ): void {}
  arcTo(_x1: number, _y1: number, _x2: number, _y2: number, _radius: number): void {}
  ellipse(
    _x: number,
    _y: number,
    _radiusX: number,
    _radiusY: number,
    _rotation: number,
    _startAngle: number,
    _endAngle: number,
    _counterclockwise?: boolean
  ): void {}
  rect(_x: number, _y: number, _w: number, _h: number): void {}
  roundRect(_x: number, _y: number, _w: number, _h: number, _radii?: number | number[]): void {}
}

/**
 * Polyfill estándar de ImageData para rutas auxiliares de pdfjs-dist sin @napi-rs/canvas.
 */
export class ServerlessImageData {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'srgb' = 'srgb';

  constructor(dataOrWidth: Uint8ClampedArray | number, widthOrHeight: number, maybeHeight?: number) {
    if (typeof dataOrWidth === 'number') {
      const width = Math.max(1, Math.trunc(dataOrWidth));
      const height = Math.max(1, Math.trunc(widthOrHeight));
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4);
      return;
    }

    const width = Math.max(1, Math.trunc(widthOrHeight));
    const height =
      maybeHeight !== undefined
        ? Math.max(1, Math.trunc(maybeHeight))
        : Math.max(1, Math.trunc(dataOrWidth.length / (4 * width)));
    this.width = width;
    this.height = height;
    this.data = dataOrWidth;
  }
}

/**
 * Garantiza los globales mínimos que `pdfjs-dist` requiere al inicializarse en Node.js
 * serverless (Vercel Linux), sin depender del binario nativo `@napi-rs/canvas`.
 */
export function ensurePdfServerlessPolyfills(): void {
  const g = globalThis as Record<string, unknown>;

  if (typeof g['DOMMatrix'] === 'undefined') {
    Object.defineProperty(globalThis, 'DOMMatrix', {
      value: ServerlessDOMMatrix,
      configurable: true,
      writable: true,
    });
  }

  if (typeof g['Path2D'] === 'undefined') {
    Object.defineProperty(globalThis, 'Path2D', {
      value: ServerlessPath2D,
      configurable: true,
      writable: true,
    });
  }

  if (typeof g['ImageData'] === 'undefined') {
    Object.defineProperty(globalThis, 'ImageData', {
      value: ServerlessImageData,
      configurable: true,
      writable: true,
    });
  }

  // En Node 22+ ESM, globalThis.navigator es solo getter; si language está vacío (Linux sin LANG),
  // pdf.mjs intenta `globalThis.navigator = ...` y lanza TypeError. Definirlo con defineProperty evita el fallo.
  const nav = g['navigator'] as
    | { language?: unknown; userAgent?: unknown; platform?: unknown }
    | undefined;
  if (!nav || typeof nav.language !== 'string' || nav.language.trim().length === 0) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        language: 'en-US',
        languages: ['en-US'],
        platform: typeof nav?.platform === 'string' ? nav.platform : '',
        userAgent: typeof nav?.userAgent === 'string' ? nav.userAgent : '',
      },
      configurable: true,
      writable: true,
    });
  }
}

let workerInitPromise: Promise<string | undefined> | null = null;

function resolvePdfWorkerPath(): string | undefined {
  const rootRequire = createRequire(import.meta.url);
  const pdfParseEntry = rootRequire.resolve('pdf-parse');
  const pdfParseRequire = createRequire(pdfParseEntry);

  try {
    return pdfParseRequire.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  } catch {
    const bundledWorkerCandidates = [
      path.resolve(path.dirname(pdfParseEntry), '../../worker/pdf.worker.mjs'),
      path.resolve(path.dirname(pdfParseEntry), '../cjs/pdf.worker.mjs'),
    ];
    for (const candidate of bundledWorkerCandidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return undefined;
  }
}

/**
 * Precarga `pdf.worker.mjs` en el hilo principal (`globalThis.pdfjsWorker`) para que `pdfjs-dist`
 * ejecute el worker en memoria sin depender de rutas relativas dinámicas en serverless.
 */
export function ensurePdfWorkerLoaded(): Promise<string | undefined> {
  if (workerInitPromise) {
    return workerInitPromise;
  }

  workerInitPromise = (async (): Promise<string | undefined> => {
    try {
      ensurePdfServerlessPolyfills();

      const workerPath = resolvePdfWorkerPath();
      if (!workerPath) {
        return undefined;
      }

      const workerUrl = pathToFileURL(workerPath).href;
      const g = globalThis as Record<string, unknown>;
      if (!g['pdfjsWorker']) {
        await import(/* @vite-ignore */ workerUrl);
      }

      return workerUrl;
    } catch {
      const g = globalThis as Record<string, unknown>;
      if (!g['pdfjsWorker']) {
        workerInitPromise = null;
      }
      return undefined;
    }
  })();

  return workerInitPromise;
}
