import type { Detection, PiiKind } from '../../contracts/privacy.js';
import {
  PLACEHOLDER_EXACT_RE,
  PLACEHOLDER_GLOBAL_RE,
  isMaskedValue,
  isPrivacySentinel,
} from './column-rules.js';

const wordChar = /[A-Za-z0-9_]/;

/** Run-scoped memory only. Never persist this registry. */
export class KnownValues {
  private readonly values = new Map<string, PiiKind>();

  add(value: string, kind: PiiKind): void {
    const trimmed = value.trim();
    if (
      Buffer.byteLength(trimmed, 'utf8') >= 8 &&
      !PLACEHOLDER_EXACT_RE.test(trimmed) &&
      !isPrivacySentinel(trimmed) &&
      !isMaskedValue(trimmed)
    ) {
      this.values.set(trimmed, kind);
    }
  }

  detect(text: string, column = ''): Detection[] {
    if (this.values.size === 0 || !text) return [];
    const skipped: Array<[number, number]> = [];
    for (const m of text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
      skipped.push([m.index!, m.index! + m[0].length]);
    }
    const overlapsPlaceholder = (start: number, end: number): boolean =>
      skipped.some(([ps, pe]) => start < pe && end > ps);

    const out: Detection[] = [];
    for (const [value, kind] of this.values) {
      const checkLeft = wordChar.test(value[0]);
      const checkRight = wordChar.test(value[value.length - 1]);
      let start = text.indexOf(value);
      while (start >= 0) {
        const end = start + value.length;
        const boundaryOk =
          (!checkLeft || !wordChar.test(text[start - 1] ?? '')) &&
          (!checkRight || !wordChar.test(text[end] ?? ''));
        if (boundaryOk && !overlapsPlaceholder(start, end)) {
          out.push({ kind, by: 'known-values', column, start, end, confidence: 1 });
        }
        start = text.indexOf(value, start + 1);
      }
    }
    return out;
  }
}
