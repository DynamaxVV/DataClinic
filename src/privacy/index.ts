import type { Detection } from '../contracts/privacy.js';
import { columnRules } from './detectors/column-rules.js';
import { valueRules } from './detectors/value-rules.js';
import { KnownValues } from './detectors/known-values.js';
import { ner } from './detectors/ner.js';
import type { LocalNerBackend } from './ner/runtime.js';

export type RuntimeDetection = Detection & { suspected?: true };

export function toContractDetection(detection: RuntimeDetection): Detection {
  const { suspected: _suspected, ...contract } = detection;
  return contract;
}

function subtractIntervals(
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

function addClaimedInterval(claimed: { start: number; end: number }[], start: number, end: number): void {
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
 * Merge layered detections while preserving 100% union coverage:
 * higher-priority spans keep their full range (ordered by layer priority, then earliest start / longest end),
 * while partially overlapping spans retain uncovered tail/prefix slices so no detected characters leak.
 */
function mergeLayeredDetections(layers: readonly (readonly RuntimeDetection[])[]): RuntimeDetection[] {
  const claimed: { start: number; end: number }[] = [];
  const out: RuntimeDetection[] = [];
  for (const layer of layers) {
    const ordered = [...layer].sort((a, b) => a.start - b.start || b.end - a.end);
    for (const span of ordered) {
      if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < 0 || span.end <= span.start) {
        throw new Error('Invalid privacy span');
      }
      for (const piece of subtractIntervals(span.start, span.end, claimed)) {
        out.push({ ...span, start: piece.start, end: piece.end });
        addClaimedInterval(claimed, piece.start, piece.end);
      }
    }
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

export class PrivacyChain {
  readonly known = new KnownValues();

  constructor(private readonly backend?: LocalNerBackend) {}

  getNerBackend(): LocalNerBackend | undefined {
    return this.backend;
  }

  /**
   * Seed KnownValues from deterministic detectors (columnRules + valueRules) WITHOUT triggering
   * `known.detect()`, so batch Pass-1 seeding runs in O(M) and compiles the Aho-Corasick trie once.
   */
  async seed(text: string, column = '', _freeText = false): Promise<void> {
    for (const s of columnRules(text, column)) {
      const slice = text.slice(s.start, s.end);
      if (s.kind === 'NAME' && (Buffer.byteLength(slice, 'utf8') >= 6 || slice.length >= 4)) {
        this.known.addExplicit(slice, 'NAME');
      } else {
        this.known.add(slice, s.kind);
      }
    }
    for (const s of valueRules(text, column)) {
      this.known.add(text.slice(s.start, s.end), s.kind);
    }
  }

  async detect(text: string, column = '', freeText = false, registerKnown = true): Promise<RuntimeDetection[]> {
    const deterministic: RuntimeDetection[] = [
      ...columnRules(text, column),
      ...valueRules(text, column),
    ];
    if (registerKnown) {
      for (const s of deterministic) {
        this.known.add(text.slice(s.start, s.end), s.kind);
      }
    }
    const knownHits: RuntimeDetection[] = this.known.detect(text, column);
    const suspected: RuntimeDetection[] = await ner(text, column, freeText, this.backend);
    return mergeLayeredDetections([deterministic, knownHits, suspected]);
  }
}

export * from './detectors/column-rules.js';
export * from './detectors/free-text.js';
export * from './detectors/value-rules.js';
export * from './detectors/known-values.js';
export * from './detectors/ner.js';
export * from './merge.js';
export * from './pseudonym.js';
export * from './transforms.js';
export * from './outbound.js';
export * from './ner/manifest.js';
export * from './ner/runtime.js';
export * from './ner/cache.js';
export * from './ner/tokenizer.js';
