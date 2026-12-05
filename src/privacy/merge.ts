import type { Detection } from '../contracts/privacy.js';

/** Call per cell; UTF-16 offsets, earliest start then longest, stable ties. */
export function mergeSpans<T extends Pick<Detection, 'start' | 'end'>>(spans: readonly T[]): T[] {
  const out: T[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
      throw new Error('Invalid privacy span');
    }
    if (!out.length || span.start >= out[out.length - 1].end) out.push(span);
  }
  return out;
}
