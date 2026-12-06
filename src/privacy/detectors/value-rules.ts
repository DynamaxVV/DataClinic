import type { Detection, PiiKind } from '../../contracts/privacy.js';
import { mergeSpans } from '../merge.js';
import {
  columnKind,
  isNonPiiColumn,
  isNonPiiScalarValue,
  normalizeFullwidthPii,
  validPhone,
  validIdCard,
  validBankCard,
} from './column-rules.js';

export interface ValueRule {
  kind: PiiKind;
  re: RegExp;
  markers: string[];
  back: number;
  ahead: number;
  bound?: boolean;
  skipNonPiiColumn?: boolean;
  ok?: (value: string) => boolean;
  at?: (text: string, start: number, end: number, colKind?: PiiKind) => boolean;
}

export const quantityUnits =
  /^\s*(?:(?:万元|bytes|kb|mb)(?![A-Za-z0-9_])|%|(?:位|条|元|人|次|户|个|件)(?!(?:人|员|次|日|置|于|件|款|名|口|体|素|民|数)))/i;

const explicitPiiPrefix =
  /(?:手机|电话|固话|座机|身份证|银行卡|银行账号|卡号|(?<![A-Za-z])(?:phone|tel|telephone|mobile|cell|id[_\s]?card|bank[_\s]?(?:card|account|acct))(?![A-Za-z]))[\s:：=\-._]*(?:编号|号码?|id|no\.?|number|#)?[\s:：=]*$/i;

const nonPiiPrefix =
  /(?:(?:订单号?|证书号?|编号|单号|流水号|工单号?|金额|数量|哈希)|(?<![A-Za-z])(?:order|trace|req|request|id|no\.|amount|certificate|hash|issue|ticket|invoice|batch|ref)(?![A-Za-z])(?:\s*#)?)(?:[\s:：=]*)$/i;

const urlPathPrefix =
  /(?:https?:\/\/[^\s"'<>]+|(?:^|[\s"'(=,:])(?:\/[A-Za-z0-9._~%-]+)+)\/$/i;

const uuidRe =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;

function isUrlPath(t: string, s: number): boolean {
  if (t[s - 1] !== '/') return false;
  return urlPathPrefix.test(t.slice(Math.max(0, s - 256), s));
}

function isInsideUuid(t: string, s: number, e: number): boolean {
  const lo = Math.max(0, s - 36);
  const hi = Math.min(t.length, e + 36);
  uuidRe.lastIndex = 0;
  for (const m of t.slice(lo, hi).matchAll(uuidRe)) {
    const us = lo + m.index!;
    const ue = us + m[0].length;
    if (s >= us && e <= ue) return true;
  }
  return false;
}

function isDecimalFloatSpan(t: string, s: number, e: number, before: string): boolean {
  const val = t.slice(s, e);
  // Fractional digits immediately after `<digit>.` (e.g. `0.13800138000`, `POINT(120.13800138000 30.25)`).
  // Matches containing `-`/`－`/space (e.g. `1.0571-88886666`) are never numeric decimals.
  if (s >= 2 && t[s - 1] === '.' && /\d/.test(t[s - 2] ?? '') && !/[-－\s]/.test(val)) {
    return true;
  }
  // Multi-decimal or non-zero fractional float suffix (e.g. `13800138000.00`, `13800138000.57`)
  // in neutral text; preserves sentence-ending `13800138000.`, Excel `.0` floatification, and explicit PII cues.
  if (
    t[e] === '.' &&
    /^\.(?:\d{2,}|[1-9])/.test(t.slice(e)) &&
    !explicitPiiPrefix.test(before)
  ) {
    return true;
  }
  return false;
}

function contextOK(t: string, s: number, e: number, colKind?: PiiKind): boolean {
  if (isInsideUuid(t, s, e)) return false;
  // Inside explicit PII columns (e.g. `手机号`, `联系电话`, `银行卡号`), annotated values like
  // `"13800138000.00"` or `"4111111111111111 (工行)"` must never be suppressed by neutral-text heuristics.
  if (colKind === 'PHONE' || colKind === 'BANK_CARD' || colKind === 'ID_CARD') {
    return true;
  }
  const before = t.slice(Math.max(0, s - 32), s);
  if (!explicitPiiPrefix.test(before) && nonPiiPrefix.test(before)) return false;
  if (quantityUnits.test(t.slice(e))) return false;
  if (isUrlPath(t, s)) return false;
  if (isDecimalFloatSpan(t, s, e, before)) return false;
  return true;
}

function landlineContextOK(t: string, s: number, e: number, colKind?: PiiKind): boolean {
  if (!contextOK(t, s, e, colKind)) return false;
  if (colKind === 'PHONE') return true;
  const val = t.slice(s, e);
  // Hyphenated or parenthesized landlines carry structural cues; bare 0-prefixed 10-12 digit numbers
  // in neutral columns (e.g. print serials or device IDs) require an explicit phone/tel prefix.
  if (val.includes('-') || val.includes('－') || val.startsWith('(')) return true;
  const before = t.slice(Math.max(0, s - 32), s);
  return explicitPiiPrefix.test(before);
}

/** Strict 1:1 UTF-16 length-preserving ASCII lowercasing (avoids Unicode expansion like İ -> i\u0307). */
function toAsciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const wordChar = /[A-Za-z0-9_]/;

export const defaultValueRules: ValueRule[] = [
  {
    kind: 'EMAIL',
    re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    markers: ['@'],
    back: 128,
    ahead: 256,
    bound: true,
    skipNonPiiColumn: false,
  },
  {
    kind: 'ID_CARD',
    re: /[1-9]\d{16}[\dXx]/g,
    markers: ['19', '20'],
    back: 6,
    ahead: 18,
    bound: true,
    skipNonPiiColumn: false,
    ok: validIdCard,
  },
  {
    kind: 'PHONE',
    re: /(?:\+86[ -]?|0086[ -]?|86[ -])1\d{2}(?:([ -])\d{4}\1\d{4}|\d{8})/g,
    markers: ['+86', '0086', '86-', '86 '],
    back: 0,
    ahead: 18,
    bound: true,
    skipNonPiiColumn: false,
    ok: validPhone,
    at: (t, s) => !isUrlPath(t, s),
  },
  {
    kind: 'PHONE',
    re: /1\d{2}(?:([ -])\d{4}\1\d{4}|\d{8})/g,
    markers: ['1'],
    back: 0,
    ahead: 13,
    bound: true,
    skipNonPiiColumn: true,
    ok: validPhone,
    at: contextOK,
  },
  {
    kind: 'BANK_CARD',
    re: /\d(?:[ -]?\d){15,18}/g,
    markers: ['银行卡', '银行账号', '卡号', 'bank', 'card'],
    back: 40,
    ahead: 80,
    bound: true,
    skipNonPiiColumn: true,
    ok: validBankCard,
    at: contextOK,
  },
  {
    kind: 'PHONE',
    re: /(?:\(0(?:10|2\d|[3-9]\d{2})\)|0(?:10|2\d|[3-9]\d{2}))[-－ ]?\d{7,8}/g,
    markers: ['0'],
    back: 2,
    ahead: 16,
    bound: true,
    skipNonPiiColumn: true,
    at: landlineContextOK,
  },
  {
    kind: 'ACCOUNT',
    re: /(?:(?:tb|tmall|jd|pdd|dy|douyin|wx|wechat|qq|alipay)_(?=[A-Za-z0-9_-]*\d)|(?:cr|credit|[a-z]{2,6})_acct_)[A-Za-z0-9][A-Za-z0-9_-]{1,24}/gi,
    markers: ['tb_', 'tmall_', 'jd_', 'pdd_', 'dy_', 'douyin_', 'wx_', 'wechat_', 'qq_', 'alipay_', '_acct_'],
    back: 12,
    ahead: 40,
    bound: true,
    skipNonPiiColumn: true,
    at: (t, s) => !isUrlPath(t, s),
  },
];

export function valueRules(text: string, column = '', rules = defaultValueRules): Detection[] {
  const out: Detection[] = [];
  const seen = new Set<string>();
  const norm = normalizeFullwidthPii(text);
  const lower = toAsciiLower(norm);
  const colKind = columnKind(column);
  const nonPii = isNonPiiColumn(column) && isNonPiiScalarValue(norm);

  const scanWindow = (rule: ValueRule, re: RegExp, lo: number, hi: number): void => {
    re.lastIndex = 0;
    for (const m of norm.slice(lo, hi).matchAll(re)) {
      const val = m[0];
      if (!val) continue;
      const start = lo + m.index!;
      const end = start + val.length;
      const key = `${rule.kind}:${start}:${end}`;
      if (seen.has(key)) continue;
      if (
        rule.bound &&
        ((wordChar.test(val[0]) && wordChar.test(norm[start - 1] ?? '')) ||
          (wordChar.test(val[val.length - 1]) && wordChar.test(norm[end] ?? '')))
      ) {
        continue;
      }
      if ((rule.ok && !rule.ok(val)) || (rule.at && !rule.at(norm, start, end, colKind))) continue;
      seen.add(key);
      out.push({ kind: rule.kind, by: 'value-rules', column, start, end, confidence: 1 });
    }
  };

  for (const rule of rules) {
    const skip = rule.skipNonPiiColumn ?? (rule.kind !== 'EMAIL' && rule.kind !== 'ID_CARD');
    if (nonPii && skip) continue;
    const re = new RegExp(rule.re.source, rule.re.flags.replace(/[gy]/g, '') + 'g');

    // Inside an explicit BANK_CARD column, annotated cells like "4111111111111111 (工行)"
    // lack inline "银行卡" text markers, so scan the cell directly.
    if (rule.kind === 'BANK_CARD' && colKind === 'BANK_CARD') {
      scanWindow(rule, re, 0, norm.length);
      continue;
    }

    for (const rawMarker of rule.markers) {
      if (!rawMarker) throw new Error('Empty value rule marker');
      const marker = toAsciiLower(rawMarker);
      let at = lower.indexOf(marker);
      while (at >= 0) {
        const lo = Math.max(0, at - rule.back);
        const hi = Math.min(norm.length, at + marker.length + rule.ahead);
        scanWindow(rule, re, lo, hi);
        at = lower.indexOf(marker, at + marker.length);
      }
    }
  }
  return mergeSpans(out);
}
