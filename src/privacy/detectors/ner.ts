import type { Detection } from '../../contracts/privacy.js';
import type { LocalNerBackend } from '../ner/runtime.js';
import { checkedSpans } from '../ner/cache.js';

export type SuspectedDetection = Detection & { suspected: true };

export async function ner(
  text: string,
  column: string,
  freeText: boolean,
  backend?: LocalNerBackend,
  threshold = 0.8,
): Promise<SuspectedDetection[]> {
  if (!freeText || !backend) return [];
  if (threshold < 0 || threshold > 1 || !Number.isFinite(threshold)) {
    throw new Error('Invalid NER threshold');
  }
  return checkedSpans(await backend.infer(text), text.length)
    .filter((s) => s.confidence >= threshold)
    .map((s) => ({ ...s, by: 'ner' as const, column, suspected: true as const }));
}
