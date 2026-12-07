/**
 * Ultra-subtle matte cardstock grain (<= 1.8% luminance variation, zero specks or blotches)
 * so text remains razor-sharp on large projector screens while keeping a warm paper touch.
 */

function mulberry32(seed = 49): () => number {
  let a = seed >>> 0 || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildQuietPaperGrain(mode: 'light' | 'dark'): string {
  if (typeof document === 'undefined') return 'none';
  const size = 192;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return 'none';

  const rand = mulberry32(mode === 'light' ? 49 : 149);
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const isLight = mode === 'light';

  for (let i = 0, p = 0; i < size * size; i++, p += 4) {
    const v = rand() - 0.5;
    if (isLight) {
      if (v >= 0) {
        d[p] = 251;
        d[p + 1] = 247;
        d[p + 2] = 238;
        d[p + 3] = Math.round(v * 14);
      } else {
        d[p] = 92;
        d[p + 1] = 66;
        d[p + 2] = 48;
        d[p + 3] = Math.round(-v * 10);
      }
    } else {
      if (v >= 0) {
        d[p] = 240;
        d[p + 1] = 225;
        d[p + 2] = 200;
        d[p + 3] = Math.round(v * 10);
      } else {
        d[p] = 12;
        d[p + 1] = 8;
        d[p + 2] = 6;
        d[p + 3] = Math.round(-v * 12);
      }
    }
  }
  ctx.putImageData(img, 0, 0);
  return `url("${canvas.toDataURL('image/png')}")`;
}

let cachedLight: string | null = null;
let cachedDark: string | null = null;

export function initPaperSurfaceCssVars(): void {
  if (typeof document === 'undefined') return;
  try {
    if (!cachedLight) cachedLight = buildQuietPaperGrain('light');
    if (!cachedDark) cachedDark = buildQuietPaperGrain('dark');
    const root = document.documentElement;
    root.style.setProperty('--paper-tex-light', cachedLight);
    root.style.setProperty('--paper-tex-dark', cachedDark);
  } catch {
    // Fallback cleanly to solid warm cardstock color
  }
}
