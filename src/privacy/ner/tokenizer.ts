import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Token } from './runtime.js';

interface NativeEncoding {
  getIds(): number[];
  getOffsets(): number[][];
}

interface NativeTokenizer {
  encode(
    sentence: string,
    pair?: string | null,
    encodeOptions?: { addSpecialTokens?: boolean } | null,
  ): Promise<NativeEncoding>;
}

interface NativeTokenizersModule {
  Tokenizer: {
    fromFile(path: string): NativeTokenizer;
    fromString(json: string): NativeTokenizer;
  };
}

/**
 * Build a lookup table mapping Unicode code-point index -> UTF-16 code unit offset.
 * Rust `tokenizers` reports offsets in Unicode scalar values (code points), whereas
 * JavaScript `String.prototype.slice` operates on UTF-16 code units.
 */
export function buildCodePointToUtf16Map(text: string): number[] {
  const map: number[] = [0];
  let utf16 = 0;
  for (const ch of text) {
    utf16 += ch.length;
    map.push(utf16);
  }
  return map;
}

export function mapCodePointOffsetsToUtf16(
  cpToUtf16: readonly number[],
  startCp: number,
  endCp: number,
): [number, number] {
  if (
    !Number.isInteger(startCp) ||
    !Number.isInteger(endCp) ||
    startCp < 0 ||
    endCp < startCp ||
    endCp >= cpToUtf16.length
  ) {
    throw new Error(`Invalid tokenizer code-point offset [${startCp}, ${endCp}]`);
  }
  return [cpToUtf16[startCp], cpToUtf16[endCp]];
}

function wrapNativeTokenizer(tokenizer: NativeTokenizer): (text: string) => Promise<Token[]> {
  return async (text: string): Promise<Token[]> => {
    if (text.length === 0) return [];
    const encoding = await tokenizer.encode(text, null, { addSpecialTokens: false });
    const ids = encoding.getIds();
    const offsets = encoding.getOffsets();
    if (ids.length !== offsets.length) {
      throw new Error('Tokenizer returned mismatched ids and offsets');
    }
    const cpToUtf16 = buildCodePointToUtf16Map(text);
    const tokens: Token[] = new Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const [startCp, endCp] = offsets[i];
      const [start, end] = mapCodePointOffsetsToUtf16(cpToUtf16, startCp, endCp);
      tokens[i] = { id: ids[i], start, end };
    }
    return tokens;
  };
}

async function importNativeTokenizers(): Promise<NativeTokenizersModule> {
  const modName = 'tokenizers';
  try {
    return (await import(modName)) as NativeTokenizersModule;
  } catch {
    throw new Error(
      'Install tokenizers in the host environment, or inject options.tokenize for local NER inference',
    );
  }
}

export async function loadAstrLinkTokenizerFromBuffer(
  tokenizerBytes: Buffer,
): Promise<(text: string) => Promise<Token[]>> {
  const mod = await importNativeTokenizers();
  const tokenizer = mod.Tokenizer.fromString(tokenizerBytes.toString('utf8'));
  return wrapNativeTokenizer(tokenizer);
}

export async function loadAstrLinkTokenizer(
  tokenizerJsonPath: string,
): Promise<(text: string) => Promise<Token[]>> {
  return loadAstrLinkTokenizerFromBuffer(await readFile(tokenizerJsonPath));
}

export function astrLinkTokenizerPath(dir: string): string {
  return join(dir, 'tokenizer.json');
}
