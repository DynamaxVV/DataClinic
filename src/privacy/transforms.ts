import { createHash } from 'node:crypto';
import { ContractError } from '../contracts/envelope.js';
import type { PiiKind } from '../contracts/privacy.js';
import {
  isPrivacySentinel,
  normalizeFullwidthPii,
  validBankCard,
  validIdCard,
  validLandline,
  validPhone,
} from './detectors/column-rules.js';
import { pseudonymWithDigest } from './pseudonym.js';

export type MaskPartialKind = 'PHONE' | 'ID_CARD' | 'BANK_CARD' | 'EMAIL';

const MASK_PARTIAL_KINDS = new Set<PiiKind>(['PHONE', 'ID_CARD', 'BANK_CARD', 'EMAIL']);

const EMAIL_EXACT_RE = /^([A-Za-z0-9_.+%-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;
const LANDLINE_CAPTURE_RE = /^\(?(0(?:10|2\d|[3-9]\d{2}))\)?[- ]?(\d{7,8})$/;
const PHONE_MASKED_RE =
  /^(?:1(?:3\d|4[5-9]|5[0-35-9]|6[2567]|7[0-8]|8\d|9[0-35-9])\*{4}\d{4}|0(?:10|2\d|[3-9]\d{2})-\*{3,4}\d{4})$/;
const ID_CARD_MASKED_RE = /^[1-9]\d{5}\*{12}$/;
const BANK_CARD_MASKED_RE = /^\d{6}\*{6,9}\d{4}$/;
const EMAIL_MASKED_RE = /^[A-Za-z0-9_.+%-]\*\*\*@[a-z0-9.-]+\.[a-z]{2,}$/;
const PSEUDONYM_RE = /^\{\{(PHONE|EMAIL|ID_CARD|BANK_CARD|NAME|ADDRESS|ACCOUNT)_[a-z2-7]{8}\}\}$/;

export function isMaskPartialKind(kind: PiiKind): kind is MaskPartialKind {
  return MASK_PARTIAL_KINDS.has(kind);
}

/**
 * Compute a non-secret 12-char hex identifier for an HMAC pseudonym key using domain separation.
 * Raw key bytes are never exposed or stored in receipts or DuckDB metadata.
 */
export function computePseudonymKeyFingerprint(key: Buffer): string {
  if (key.length < 32) {
    throw new Error('Privacy key must contain at least 32 bytes');
  }
  return createHash('sha256')
    .update('dataclinic-pseudonym-key-id\0')
    .update(key)
    .digest('hex')
    .slice(0, 12);
}

/**
 * Canonicalize structured values prior to deterministic HMAC pseudonymization so
 * cross-table representations of the same entity (e.g. `+86 138-1234-5678` vs `13812345678`)
 * map to identical `{{KIND_xxxxxxxx}}` tokens.
 */
export function normalizeValueForPseudonym(raw: string, kind: PiiKind): string | null {
  const trimmed = raw.trim();
  if (!trimmed || isPrivacySentinel(trimmed)) return null;

  switch (kind) {
    case 'PHONE': {
      const norm = normalizeFullwidthPii(trimmed);
      if (validPhone(trimmed)) {
        return norm.replace(/^(?:(?:\+|00)86[ -]?|86[ -])/, '').replace(/[ -]/g, '');
      }
      if (validLandline(trimmed)) {
        const m = LANDLINE_CAPTURE_RE.exec(norm);
        if (m) return `${m[1]}-${m[2]}`;
      }
      return trimmed;
    }
    case 'ID_CARD':
      return validIdCard(trimmed) ? normalizeFullwidthPii(trimmed).toUpperCase() : trimmed;
    case 'BANK_CARD':
      return validBankCard(trimmed) ? normalizeFullwidthPii(trimmed).replace(/[ -]/g, '') : trimmed;
    case 'EMAIL':
      return EMAIL_EXACT_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
    case 'NAME':
    case 'ADDRESS':
    case 'ACCOUNT':
      return trimmed;
  }
}

/**
 * Deterministically apply structured partial masking while retaining analytical prefix/domain features.
 * Unparseable or malformed non-sentinel strings fail closed to `[MASKED]`.
 */
export function maskPartialValue(raw: string | null | undefined, kind: MaskPartialKind): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw === '') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (isPrivacySentinel(trimmed)) return null;

  switch (kind) {
    case 'PHONE': {
      if (PHONE_MASKED_RE.test(trimmed)) return trimmed;
      const norm = normalizeFullwidthPii(trimmed);
      if (validPhone(trimmed)) {
        const digits = norm.replace(/^(?:(?:\+|00)86[ -]?|86[ -])/, '').replace(/[ -]/g, '');
        if (/^1\d{10}$/.test(digits)) {
          return `${digits.slice(0, 3)}****${digits.slice(7)}`;
        }
      }
      if (validLandline(trimmed)) {
        const m = LANDLINE_CAPTURE_RE.exec(norm);
        if (m) {
          const [, area, local] = m;
          return `${area}-${'*'.repeat(local.length - 4)}${local.slice(-4)}`;
        }
      }
      return '[MASKED]';
    }
    case 'ID_CARD': {
      if (ID_CARD_MASKED_RE.test(trimmed)) return trimmed;
      if (validIdCard(trimmed)) {
        const norm = normalizeFullwidthPii(trimmed);
        // Retain ONLY the 6-digit administrative area code; mask birth date and tail digits completely.
        return `${norm.slice(0, 6)}${'*'.repeat(12)}`;
      }
      return '[MASKED]';
    }
    case 'BANK_CARD': {
      if (BANK_CARD_MASKED_RE.test(trimmed)) return trimmed;
      if (validBankCard(trimmed)) {
        const digits = normalizeFullwidthPii(trimmed).replace(/[ -]/g, '');
        return `${digits.slice(0, 6)}${'*'.repeat(digits.length - 10)}${digits.slice(-4)}`;
      }
      return '[MASKED]';
    }
    case 'EMAIL': {
      if (EMAIL_MASKED_RE.test(trimmed)) return trimmed;
      const m = EMAIL_EXACT_RE.exec(trimmed);
      if (m) {
        const [, local, domain] = m;
        return `${local[0]}***@${domain.toLowerCase()}`;
      }
      return '[MASKED]';
    }
  }
}

/**
 * Vectorized `mask_partial` transform over a column slice. Fails closed (`undefined`)
 * when `kind` is not one of the 4 supported structured PII kinds.
 */
export function maskPartialColumn(values: readonly (string | null)[], kind: PiiKind): (string | null)[] | undefined {
  if (!isMaskPartialKind(kind)) return undefined;
  return values.map((v) => maskPartialValue(v, kind));
}

/**
 * Create a per-column deterministic HMAC pseudonymizer with 40-bit truncation collision detection.
 */
export function createColumnPseudonymizer(
  kind: PiiKind,
  key: Buffer,
): (raw: string | null | undefined) => string | null {
  if (key.length < 32) {
    throw new Error('Privacy key must contain at least 32 bytes');
  }
  const fingerprints = new Map<string, string>();
  return (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    if (raw === '') return '';
    if (!raw.trim()) return '';
    const normalized = normalizeValueForPseudonym(raw, kind);
    if (normalized === null) return null;
    const { placeholder, digest } = pseudonymWithDigest(kind, normalized, key);
    const existing = fingerprints.get(placeholder);
    if (existing !== undefined && existing !== digest) {
      throw new ContractError('OUTBOUND_BLOCKED', 'Pseudonym collision');
    }
    fingerprints.set(placeholder, digest);
    return placeholder;
  };
}

/**
 * Deterministically infer a structured PII kind from sample cell values when column headers are opaque.
 */
export function inferStructuredPiiKindFromValues(values: readonly string[]): PiiKind | undefined {
  const candidates: string[] = [];
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed || isPrivacySentinel(trimmed)) continue;
    candidates.push(trimmed);
    if (candidates.length >= 50) break;
  }
  if (candidates.length === 0) return undefined;

  const minHits = candidates.length > 2 ? Math.max(2, Math.ceil(candidates.length * 0.6)) : 1;
  const counts: Array<[PiiKind, number]> = [
    ['ID_CARD', candidates.filter((v) => validIdCard(v) || ID_CARD_MASKED_RE.test(v)).length],
    ['PHONE', candidates.filter((v) => validPhone(v) || validLandline(v) || PHONE_MASKED_RE.test(v)).length],
    ['BANK_CARD', candidates.filter((v) => validBankCard(v) || BANK_CARD_MASKED_RE.test(v)).length],
    ['EMAIL', candidates.filter((v) => EMAIL_EXACT_RE.test(v) || EMAIL_MASKED_RE.test(v)).length],
  ];
  for (const [kind, hits] of counts) {
    if (hits >= minHits) return kind;
  }
  return undefined;
}

/**
 * Validate that a materialized non-null cell strictly conforms to the declared output grammar
 * of a feature-preserving transform (`pseudonymize` or `mask_partial`).
 */
export function isValidTransformedValue(
  value: string,
  decision: 'pseudonymize' | 'mask_partial',
  kind: PiiKind,
): boolean {
  if (decision === 'pseudonymize') {
    const m = PSEUDONYM_RE.exec(value);
    return Boolean(m && m[1] === kind);
  }
  if (value === '[MASKED]') return true;
  switch (kind) {
    case 'PHONE':
      return PHONE_MASKED_RE.test(value);
    case 'ID_CARD':
      return ID_CARD_MASKED_RE.test(value);
    case 'BANK_CARD':
      return BANK_CARD_MASKED_RE.test(value);
    case 'EMAIL':
      return EMAIL_MASKED_RE.test(value);
    case 'NAME':
    case 'ADDRESS':
    case 'ACCOUNT':
      return false;
  }
}
