import type { Detection, PiiKind } from '../../contracts/privacy.js';
import {
  PLACEHOLDER_EXACT_RE,
  PLACEHOLDER_GLOBAL_RE,
  isMaskedValue,
  isPrivacySentinel,
} from './column-rules.js';

const wordChar = /[A-Za-z0-9_]/;

interface AcOutput {
  len: number;
  kind: PiiKind;
  checkLeft: boolean;
  checkRight: boolean;
}

interface AcNode {
  next: Map<number, number>;
  fail: number;
  dictFail: number;
  outputs: AcOutput[] | null;
}

/** Run-scoped memory only. Never persist this registry. */
export class KnownValues {
  private readonly values = new Map<string, PiiKind>();
  private nodes: AcNode[] | null = null;
  private dirty = false;

  add(value: string, kind: PiiKind): void {
    const trimmed = value.trim();
    if (
      Buffer.byteLength(trimmed, 'utf8') >= 8 &&
      !PLACEHOLDER_EXACT_RE.test(trimmed) &&
      !isPrivacySentinel(trimmed) &&
      !isMaskedValue(trimmed)
    ) {
      if (this.values.get(trimmed) !== kind) {
        this.values.set(trimmed, kind);
        this.dirty = true;
      }
    }
  }

  /**
   * Register an explicitly designated sensitive value (e.g. from `--sensitive-cols`) using a
   * >= 2 UTF-16 char threshold so short explicit names/aliases (`AliceSmith`, `张三`, `Li`) are caught.
   */
  addExplicit(value: string, kind: PiiKind): void {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      !/^\d{1,3}$/.test(trimmed) &&
      !PLACEHOLDER_EXACT_RE.test(trimmed) &&
      !isPrivacySentinel(trimmed) &&
      !isMaskedValue(trimmed)
    ) {
      if (this.values.get(trimmed) !== kind) {
        this.values.set(trimmed, kind);
        this.dirty = true;
      }
    }
  }

  private ensureAutomaton(): AcNode[] {
    if (this.nodes && !this.dirty) return this.nodes;

    const nodes: AcNode[] = [{ next: new Map(), fail: 0, dictFail: 0, outputs: null }];

    for (const [value, kind] of this.values) {
      let cur = 0;
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        let nxt = nodes[cur].next.get(code);
        if (nxt === undefined) {
          nxt = nodes.length;
          nodes[cur].next.set(code, nxt);
          nodes.push({ next: new Map(), fail: 0, dictFail: 0, outputs: null });
        }
        cur = nxt;
      }
      const entry: AcOutput = {
        len: value.length,
        kind,
        checkLeft: wordChar.test(value[0]),
        checkRight: wordChar.test(value[value.length - 1]),
      };
      const curOutputs = nodes[cur].outputs;
      if (curOutputs === null) nodes[cur].outputs = [entry];
      else curOutputs.push(entry);
    }

    // BFS to build Aho-Corasick failure and dictionary-suffix links in O(total pattern chars)
    const queue: number[] = [];
    for (const child of nodes[0].next.values()) {
      nodes[child].fail = 0;
      nodes[child].dictFail = 0;
      queue.push(child);
    }
    let head = 0;
    while (head < queue.length) {
      const state = queue[head++];
      for (const [code, target] of nodes[state].next) {
        let f = nodes[state].fail;
        while (f !== 0 && !nodes[f].next.has(code)) {
          f = nodes[f].fail;
        }
        const nextFail = nodes[f].next.get(code) ?? 0;
        nodes[target].fail = nextFail;
        nodes[target].dictFail = nodes[nextFail].outputs ? nextFail : nodes[nextFail].dictFail;
        queue.push(target);
      }
    }

    this.nodes = nodes;
    this.dirty = false;
    return nodes;
  }

  detect(text: string, column = ''): Detection[] {
    if (this.values.size === 0 || !text) return [];
    const nodes = this.ensureAutomaton();

    let skipped: Array<[number, number]> | null = null;
    if (text.includes('{{')) {
      skipped = [];
      for (const m of text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
        skipped.push([m.index!, m.index! + m[0].length]);
      }
      if (skipped.length === 0) skipped = null;
    }
    const overlapsPlaceholder = (start: number, end: number): boolean =>
      skipped !== null && skipped.some(([ps, pe]) => start < pe && end > ps);

    const out: Detection[] = [];
    let state = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      while (state !== 0 && !nodes[state].next.has(code)) {
        state = nodes[state].fail;
      }
      state = nodes[state].next.get(code) ?? 0;

      let outState = nodes[state].outputs ? state : nodes[state].dictFail;
      while (outState !== 0) {
        const outputs = nodes[outState].outputs!;
        for (let k = 0; k < outputs.length; k += 1) {
          const hit = outputs[k];
          const end = i + 1;
          const start = end - hit.len;
          const boundaryOk =
            (!hit.checkLeft || !wordChar.test(text[start - 1] ?? '')) &&
            (!hit.checkRight || !wordChar.test(text[end] ?? ''));
          if (boundaryOk && !overlapsPlaceholder(start, end)) {
            out.push({ kind: hit.kind, by: 'known-values', column, start, end, confidence: 1 });
          }
        }
        outState = nodes[outState].dictFail;
      }
    }
    return out;
  }
}
