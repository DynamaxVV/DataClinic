import type { Detection } from '../contracts/privacy.js';

function subtractClaimed(
  start: number,
  end: number,
  claimed: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  let cursor = start;
  const remaining: { start: number; end: number }[] = [];
  for (const c of claimed) {
    if (c.end <= cursor) continue;
    if (c.start >= end) break;
    if (c.start > cursor) {
      remaining.push({ start: cursor, end: c.start });
    }
    cursor = Math.max(cursor, c.end);
    if (cursor >= end) break;
  }
  if (cursor < end) {
    remaining.push({ start: cursor, end });
  }
  return remaining;
}

function addClaimed(claimed: { start: number; end: number }[], start: number, end: number): void {
  claimed.push({ start, end });
  claimed.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const seg of claimed) {
    const prev = merged[merged.length - 1];
    if (prev && seg.start <= prev.end) {
      prev.end = Math.max(prev.end, seg.end);
    } else {
      merged.push({ ...seg });
    }
  }
  claimed.splice(0, claimed.length, ...merged);
}

/**
 * Call per cell; UTF-16 offsets, earliest start then longest, stable ties.
 * Uses interval subtraction so partially overlapping spans retain uncovered tail/prefix
 * slices and never leak characters (e.g. phone overlapping email tail).
 */
export function mergeSpans<T extends Pick<Detection, 'start' | 'end'>>(spans: readonly T[]): T[] {
  const claimed: { start: number; end: number }[] = [];
  const out: T[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
      throw new Error('Invalid privacy span');
    }
    for (const piece of subtractClaimed(span.start, span.end, claimed)) {
      out.push({ ...span, start: piece.start, end: piece.end });
      addClaimed(claimed, piece.start, piece.end);
    }
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}
