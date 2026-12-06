import type { Detection, PiiKind } from '../../contracts/privacy.js';
import type { LocalNerBackend } from '../ner/runtime.js';
import { checkedSpans } from '../ner/cache.js';
import { validBankCard, validIdCard, validPhone } from './column-rules.js';

export type SuspectedDetection = Detection & { suspected: true };

const PURE_HEX_TOKEN_RE = /^(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{16,}$/;
const CRYPTO_BASE64_RE = /^(?:[A-Za-z0-9+/_-]{18,}={1,2}|(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9+/_-]{20,})$/;
const ACCOUNT_CONTEXT_CUE_RE = /(?:账号|账户|登录|操作|户名|account|user|login)/i;
const NUMERIC_PII_CUE_RE = /(?:身份证|证件|银行卡|卡号|账号|账户)/;
const BARE_LONG_DIGITS_RE = /^\d{18,}$/;
const TINY_ASCII_TOKEN_RE = /^[A-Za-z0-9_-]{1,2}$/;
const TINY_ASCII_ADDR_RE = /^[A-Za-z0-9_-]{1,3}$/;
const SHORT_DIGITS_RE = /^\d{1,5}$/;
const PURE_DECIMAL_RE = /^\d+\.\d+$/;
const PARTIAL_NUMERIC_PUNCT_RE = /^\d{1,6}(?:\.\d+)?[-/.、，,%]+$/;
const SHORT_CARD_OR_ID_RE = /^[\d\s\-()+]{1,14}$/;
const SHORT_PHONE_RE = /^[\d\s\-()+]{1,8}$/;
const DATE8_LITERAL_RE = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;
const PHONE_CONTEXT_CUE_RE = /(?:电话|手机|固话|座机|分机|热线|tel|phone)/i;
const DATE_LITERAL_RE =
  /^(?:\d{2,4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?[-/.]?|\d{4}年(?:\d{1,2}月(?:\d{1,2}日?)?)?|\d{1,2}月(?:\d{1,2}日?)?)(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?)?$/;
const PUBLIC_ORG_SUFFIX_RE =
  /(?:人民政府|公安局|派出所|法院|检察院|财政局|税务局|医保局|社保局|管委会|管理局|委员会|人民医院|中心医院|中医院|卫生院|卫生服务中心|养老院|敬老院|福利院|护理院|养老服务中心|法律服务所|律师事务所|公证处|幼儿园|小学|中学|学校|大学|学院|研究院|研究所|服务中心|指导中心|检验中心|监测站|卫生站|社区医院|药房|药店|有限公司|有限责任公司|股份有限公司)$/;
const RESIDENTIAL_MARKER_RE = /[号栋幢单元室层路街巷弄村]/;
const GENERIC_ADMIN_NOUN_RE =
  /^(?:省|省份|市|城市|地市|区|县|区县|县区|镇|乡|乡镇|街|街道|镇街|街镇|社区|村|村社|行政村|居委会|村委会|地区|区域|行政区|行政区划|地址|住址|地点|位置|所属街道|所属社区|所属乡镇|所属区县|所属地区|所属区域)$/;

/**
 * Suppress known high-false-positive NER shapes (Hex/Base64 secrets, long non-checksum numeric
 * business keys, 1–2 char ASCII fragments, standalone calendar dates, and public institution/org names)
 * while preserving valid IDs/cards/phones, real names, residential addresses, and cued accounts.
 */
export function isLikelyNerFalsePositive(
  text: string,
  span: { kind: PiiKind; start: number; end: number },
): boolean {
  const snippet = text.slice(span.start, span.end).trim();
  if (!snippet || snippet.length <= 1) return true;
  if (validIdCard(snippet) || validBankCard(snippet) || validPhone(snippet)) {
    return false;
  }

  const prefix = text.slice(Math.max(0, span.start - 12), span.start);
  if (
    (span.kind === 'BANK_CARD' || span.kind === 'ID_CARD') &&
    SHORT_CARD_OR_ID_RE.test(snippet) &&
    !NUMERIC_PII_CUE_RE.test(prefix)
  ) {
    return true;
  }
  if (
    span.kind === 'PHONE' &&
    (SHORT_PHONE_RE.test(snippet) || DATE8_LITERAL_RE.test(snippet)) &&
    !PHONE_CONTEXT_CUE_RE.test(prefix)
  ) {
    return true;
  }
  if (PURE_HEX_TOKEN_RE.test(snippet)) return true;
  if (CRYPTO_BASE64_RE.test(snippet) && !ACCOUNT_CONTEXT_CUE_RE.test(prefix)) return true;
  if (BARE_LONG_DIGITS_RE.test(snippet) && !NUMERIC_PII_CUE_RE.test(prefix)) return true;
  if ((span.kind === 'ACCOUNT' || span.kind === 'NAME') && TINY_ASCII_TOKEN_RE.test(snippet)) {
    return true;
  }
  if (span.kind === 'ADDRESS' && (TINY_ASCII_ADDR_RE.test(snippet) || SHORT_DIGITS_RE.test(snippet))) {
    return true;
  }
  if (span.kind === 'ADDRESS' && GENERIC_ADMIN_NOUN_RE.test(snippet)) {
    return true;
  }
  if (
    span.kind === 'ACCOUNT' &&
    (DATE_LITERAL_RE.test(snippet) ||
      PURE_DECIMAL_RE.test(snippet) ||
      PARTIAL_NUMERIC_PUNCT_RE.test(snippet) ||
      SHORT_DIGITS_RE.test(snippet)) &&
    !ACCOUNT_CONTEXT_CUE_RE.test(prefix)
  ) {
    return true;
  }
  if (PUBLIC_ORG_SUFFIX_RE.test(snippet)) {
    if (span.kind === 'NAME') return true;
    if (span.kind === 'ADDRESS' && !RESIDENTIAL_MARKER_RE.test(snippet)) return true;
  }
  return false;
}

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
    .filter((s) => s.confidence >= threshold && !isLikelyNerFalsePositive(text, s))
    .map((s) => ({ ...s, by: 'ner' as const, column, suspected: true as const }));
}
