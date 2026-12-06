import type { Detection } from '../contracts/privacy.js';

/**
 * Call per cell; UTF-16 offsets, earliest start then longest, stable ties.
 * O(n log n) sweep using interval subtraction so partially overlapping spans retain
 * uncovered tail slices and never leak characters (e.g. phone overlapping email tail).
 */
export function mergeSpans<T extends Pick<Detection, 'start' | 'end'>>(spans: readonly T[]): T[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: T[] = [];
  let maxEnd = 0;
  for (const span of sorted) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
      throw new Error('Invalid privacy span');
    }
    if (span.end <= maxEnd) continue;
    const start = Math.max(span.start, maxEnd);
    out.push({ ...span, start, end: span.end });
    maxEnd = span.end;
  }
  return out;
}
