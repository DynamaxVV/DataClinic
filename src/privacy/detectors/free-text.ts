import type { ColumnStats, TableProfile } from '../../types.js';
import { checkedSpans } from '../ner/cache.js';
import type { LocalNerBackend } from '../ner/runtime.js';
import {
  PLACEHOLDER_EXACT_RE,
  columnKind,
  freeTextColumn,
  isMaskedValue,
  isNonPiiColumn,
  isNonPiiScalarValue,
  isPrivacySentinel,
  nonPiiSuffix,
} from './column-rules.js';
import { isLikelyNerFalsePositive } from './ner.js';
import { valueRules } from './value-rules.js';

const TECHNICAL_COL_RE =
  /(?:^|_)(?:id|pk|uuid|guid|md5|sha\d*|hash|token|sign|signature|cipher|base64|hex|code|lng|lon|lat|longitude|latitude|geom|wkt|geojson|url|uri|link|path|file|ext|mime|status|state|type|kind|category|level|grade|flag|tag|date|time|year|month|day)(?:$|_)|(?:主键|标识|编码|代码|序号|文号|批号|案号|字号|版本号|经度|纬度|坐标|空间|几何|网址|链接|路径|状态|类型|类别|等级|级别|年份|月份|日期|时间|密文|签名|指纹|证书|公钥|私钥)$/i;

const ISO_OR_CN_DATE_RE =
  /^\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?(?:[T\s]\d{1,2}:\d{2}(?::\d{2})?)?$/;
const URL_SCALAR_RE = /^https?:\/\/\S+$/i;
const WKT_GEOM_RE = /^(?:MULTI)?(?:POINT|LINESTRING|POLYGON)\s*\([\d\s.,()-]+\)$/i;
const HEX_SCALAR_RE = /^(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{12,}$/;
const BASE64_SCALAR_RE = /^(?:[A-Za-z0-9+/_-]{16,}={1,2}|(?=[A-Za-z0-9+/_-]*[+/])[A-Za-z0-9+/_-]{20,})$/;

const CJK_RE = /[\u4e00-\u9fff]/;
const CLAUSE_PUNCT_OR_SPACE_RE = /[，,。；;：:（）()、\s]/;
const STRONG_SENTENCE_PUNCT_RE = /[，。；：]/;
const RESIDENTIAL_ADDR_CUE_RE =
  /(?:(?:路|街|大道|巷|弄|村)\s*\d+\s*号|\d+\s*(?:幢|栋|单元|号楼|层|室))/i;
const MULTI_WORD_SPACE_RE = /\S+\s+\S+/;
const PERSONAL_CONTEXT_CUE_RE =
  /(?:联系|对接|负责|经办|委派|转交|回访|回电|通知|复核|核签|账号|账户|登录|操作|住址|地址|居住|寄送|收款|打款|证件|身份|邮箱|手机|电话|座机|银行卡|姓名|先生|女士|contact|email|phone|addr|account|user)/i;

const MAX_CLEAN_SAMPLES = 40;
const MAX_SAMPLE_ROWS = 60;

function isTechnicalOrScalarSample(sample: string): boolean {
  const s = sample.trim();
  if (!s) return true;
  if (isNonPiiScalarValue(s)) return true;
  if (/\*{2,}/.test(s) && isMaskedValue(s) && !PERSONAL_CONTEXT_CUE_RE.test(s)) return true;
  if (ISO_OR_CN_DATE_RE.test(s)) return true;
  if (URL_SCALAR_RE.test(s)) return true;
  if (WKT_GEOM_RE.test(s)) return true;
  if (HEX_SCALAR_RE.test(s)) return true;
  if (BASE64_SCALAR_RE.test(s)) return true;
  return false;
}

function collectCleanSamples(
  colName: string,
  colStats: ColumnStats | undefined,
  sampleRows: readonly Record<string, unknown>[],
): string[] {
  const seen = new Set<string>();
  const samples: string[] = [];
  const push = (raw: unknown): void => {
    if (samples.length >= MAX_CLEAN_SAMPLES) return;
    if (raw === null || raw === undefined) return;
    if (typeof raw !== 'string' && !(typeof raw === 'number' && Number.isFinite(raw))) return;
    const s = String(raw).trim();
    if (!s || isPrivacySentinel(s) || PLACEHOLDER_EXACT_RE.test(s) || seen.has(s)) return;
    seen.add(s);
    samples.push(s);
  };

  if (colStats) {
    for (const tv of colStats.topValues) push(tv.value);
    for (const pb of colStats.patternSketch) {
      for (const ex of pb.examples) push(ex);
    }
  }
  for (const row of sampleRows.slice(0, MAX_SAMPLE_ROWS)) {
    push(row[colName]);
    if (samples.length >= MAX_CLEAN_SAMPLES) break;
  }
  return samples;
}

function shouldDetectAsFreeTextColumn(
  colName: string,
  colStats: ColumnStats | undefined,
  sampleRows: readonly Record<string, unknown>[],
  rowCount: number,
  allowedExposedLower: ReadonlySet<string>,
): boolean {
  if (!colName || colName === '_row_id' || colName === '_source_sha256') return false;
  if (allowedExposedLower.has(colName.toLowerCase())) return false;
  if (columnKind(colName)) return false;
  if (freeTextColumn.test(colName)) return true;
  if (isNonPiiColumn(colName) || nonPiiSuffix.test(colName)) return false;
  if (TECHNICAL_COL_RE.test(colName)) return false;

  const inferred = colStats?.inferredType as string | undefined;
  if (inferred && inferred !== 'text') return false;

  const cleanSamples = collectCleanSamples(colName, colStats, sampleRows);
  if (cleanSamples.length === 0) return false;

  let technicalCount = 0;
  const nonTechSamples: string[] = [];
  for (const s of cleanSamples) {
    if (isTechnicalOrScalarSample(s)) {
      technicalCount += 1;
    } else {
      nonTechSamples.push(s);
    }
  }
  if (nonTechSamples.length === 0) return false;

  // Strong PII or narrative cues bypass low-cardinality enum exemptions.
  for (const s of nonTechSamples) {
    if (PERSONAL_CONTEXT_CUE_RE.test(s)) {
      return true;
    }
    if (RESIDENTIAL_ADDR_CUE_RE.test(s)) {
      return true;
    }
    if (valueRules(s, colName).length > 0) {
      return true;
    }
    if (s.length >= 12 && CJK_RE.test(s) && STRONG_SENTENCE_PUNCT_RE.test(s)) {
      return true;
    }
  }

  // Exempt clearly bounded controlled-vocabulary / taxonomy enum columns (e.g. metric or region labels with parens).
  const maxLen = cleanSamples.reduce((m, s) => Math.max(m, s.length), 0);
  if (
    colStats &&
    ((rowCount >= 10 && colStats.distinctCount <= 5 && maxLen <= 28) ||
      (rowCount >= 50 && colStats.distinctCount <= 15 && colStats.uniqueRatio <= 0.25 && maxLen <= 28) ||
      (rowCount >= 50 && colStats.distinctCount <= 120 && colStats.uniqueRatio <= 0.05 && maxLen <= 32))
  ) {
    return false;
  }

  for (const s of nonTechSamples) {
    if (s.length >= 8 && CJK_RE.test(s) && CLAUSE_PUNCT_OR_SPACE_RE.test(s)) {
      return true;
    }
  }

  if (technicalCount / cleanSamples.length >= 0.7) {
    return false;
  }

  const avgNonTechLen =
    nonTechSamples.reduce((sum, s) => sum + s.length, 0) / nonTechSamples.length;
  if (avgNonTechLen >= 16) {
    return nonTechSamples.some((s) => CJK_RE.test(s) || MULTI_WORD_SPACE_RE.test(s));
  }
  return false;
}

/**
 * Identify columns that likely carry unstructured free text (both header-matched `freeTextColumn`
 * and heuristically detected neutral columns such as `扩展信息`) using existing `TableProfile` stats.
 */
export function detectAutoFreeTextColumns(
  profile: Pick<TableProfile, 'columns' | 'sampleRows' | 'rowCount'>,
  options: { allowedExposedColumns?: Iterable<string> } = {},
): Set<string> {
  const allowedLower = new Set(
    Array.from(options.allowedExposedColumns ?? [], (c) => c.toLowerCase()),
  );
  const out = new Set<string>();
  for (const col of profile.columns) {
    if (shouldDetectAsFreeTextColumn(col.name, col, profile.sampleRows, profile.rowCount, allowedLower)) {
      out.add(col.name);
    }
  }
  return out;
}

/**
 * Identify free-text columns from a column list and sampled rows, optionally enriched by `profile` stats.
 */
export function detectAutoFreeTextColumnsFromRows(
  columns: readonly string[],
  sampleRows: readonly Record<string, unknown>[],
  options: {
    profile?: Pick<TableProfile, 'columns'> & { rowCount?: number };
    allowedExposedColumns?: Iterable<string>;
  } = {},
): Set<string> {
  const allowedLower = new Set(
    Array.from(options.allowedExposedColumns ?? [], (c) => c.toLowerCase()),
  );
  const statsByName = new Map<string, ColumnStats>();
  for (const c of options.profile?.columns ?? []) {
    statsByName.set(c.name, c);
  }
  const rowCount = options.profile?.rowCount ?? sampleRows.length;
  const out = new Set<string>();
  for (const colName of columns) {
    let colStats = statsByName.get(colName);
    if (!colStats && sampleRows.length >= 20) {
      const distinctVals = new Set<string>();
      let nonEmpty = 0;
      for (const row of sampleRows) {
        const raw = row[colName];
        if (raw === null || raw === undefined) continue;
        const s = String(raw).trim();
        if (!s || isPrivacySentinel(s) || PLACEHOLDER_EXACT_RE.test(s)) continue;
        nonEmpty += 1;
        distinctVals.add(s);
      }
      if (nonEmpty >= 20) {
        colStats = {
          name: colName,
          inferredType: 'text',
          nullCount: sampleRows.length - nonEmpty,
          emptyCount: 0,
          distinctCount: distinctVals.size,
          uniqueRatio: distinctVals.size / nonEmpty,
          topValues: [],
          patternSketch: [],
        };
      }
    }
    if (
      shouldDetectAsFreeTextColumn(
        colName,
        colStats,
        sampleRows,
        rowCount,
        allowedLower,
      )
    ) {
      out.add(colName);
    }
  }
  return out;
}

export const PLATFORM_HANDLE_VALUE_RE =
  /^(?:(?:tb|tmall|jd|pdd|dy|douyin|wx|wechat|qq|ali|alipay|cr|credit|usr|user|uid|acct|member|buyer|seller|nick|handle)[_-]|[a-z]{2,8}_(?:acct|uid|usr|handle)_)[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/i;
const SHORT_CJK_NAME_SHAPE_RE = /^[\u4e00-\u9fff·]{2,4}$/;
const SHORT_CJK_NON_PERSON_SUFFIX_RE =
  /(?:省|市|区|县|镇|乡|村|街|道|路|局|厅|部|委|办|院|所|店|仓|馆|站|校|社|司|厂|行|园|点|类|型|级|项|目|品|词|色|度|率|数|量)$/;

/** Quick heuristic check for whether any column looks like an opaque short-CJK person-name candidate requiring local NER. */
export function hasOpaqueShortCjkNameCandidates(
  profile: Pick<TableProfile, 'columns' | 'sampleRows' | 'rowCount'> & { primaryKey?: string },
  allowedExposedColumns?: Iterable<string>,
): boolean {
  const allowedLower = new Set(Array.from(allowedExposedColumns ?? [], (c) => c.toLowerCase()));
  for (const col of profile.columns) {
    if (!col.name || col.name === '_row_id' || col.name === '_source_sha256') continue;
    if (profile.primaryKey && col.name === profile.primaryKey) continue;
    if (allowedLower.has(col.name.toLowerCase())) continue;
    if (columnKind(col.name) || freeTextColumn.test(col.name)) continue;
    if (isNonPiiColumn(col.name) || nonPiiSuffix.test(col.name) || TECHNICAL_COL_RE.test(col.name)) continue;
    if (col.inferredType && col.inferredType !== 'text') continue;
    if (profile.rowCount >= 20 && col.distinctCount <= 5) continue;
    const clean = collectCleanSamples(col.name, col, profile.sampleRows).slice(0, 24);
    if (clean.length < 3) continue;
    const shortCjkCount = clean.filter(
      (s) => SHORT_CJK_NAME_SHAPE_RE.test(s) && !SHORT_CJK_NON_PERSON_SUFFIX_RE.test(s),
    ).length;
    if (shortCjkCount >= 3 && shortCjkCount / clean.length >= 0.5) return true;
  }
  return false;
}

/**
 * Value-driven short-PII column discovery for opaque/blind headers (`c1`, `col_2`, `shr`, etc.):
 * - Platform account handles (deterministic regex match across >= 60% of clean distinct samples).
 * - Short 2-4 char CJK person-name columns verified by local CPU NER (`NAME` hits >= 40%, outnumbering `ADDRESS`).
 * Requires non-trivial cardinality when row count >= 20 to avoid misclassifying small category enums.
 */
export async function detectValueDrivenShortPiiColumns(
  columns: readonly string[],
  sampleRows: readonly Record<string, unknown>[],
  options: {
    profile?: Pick<TableProfile, 'columns'> & { primaryKey?: string; rowCount?: number };
    nerBackend?: LocalNerBackend;
    allowedExposedColumns?: Iterable<string>;
  } = {},
): Promise<Map<string, 'NAME' | 'ACCOUNT'>> {
  const allowedLower = new Set(
    Array.from(options.allowedExposedColumns ?? [], (c) => c.toLowerCase()),
  );
  const statsByName = new Map<string, ColumnStats>();
  for (const c of options.profile?.columns ?? []) {
    statsByName.set(c.name, c);
  }
  const rowCount = options.profile?.rowCount ?? sampleRows.length;
  const primaryKey = options.profile?.primaryKey;
  const out = new Map<string, 'NAME' | 'ACCOUNT'>();

  for (const colName of columns) {
    if (!colName || colName === '_row_id' || colName === '_source_sha256') continue;
    if (primaryKey && colName === primaryKey) continue;
    if (allowedLower.has(colName.toLowerCase())) continue;
    if (columnKind(colName) || freeTextColumn.test(colName)) continue;
    if (isNonPiiColumn(colName) || nonPiiSuffix.test(colName) || TECHNICAL_COL_RE.test(colName)) continue;

    const colStats = statsByName.get(colName);
    const inferred = colStats?.inferredType as string | undefined;
    if (inferred && inferred !== 'text') continue;
    if (rowCount >= 20 && colStats && colStats.distinctCount <= 5) continue;

    const cleanSamples = collectCleanSamples(colName, colStats, sampleRows).slice(0, 24);
    if (cleanSamples.length < 3) continue;

    let handleHits = 0;
    const shortCjkCandidates: string[] = [];
    for (const sample of cleanSamples) {
      if (PLATFORM_HANDLE_VALUE_RE.test(sample)) {
        handleHits += 1;
      }
      if (SHORT_CJK_NAME_SHAPE_RE.test(sample) && !SHORT_CJK_NON_PERSON_SUFFIX_RE.test(sample)) {
        shortCjkCandidates.push(sample);
      }
    }

    if (handleHits >= 3 && handleHits / cleanSamples.length >= 0.6) {
      out.set(colName, 'ACCOUNT');
      continue;
    }

    if (
      options.nerBackend &&
      shortCjkCandidates.length >= 3 &&
      shortCjkCandidates.length / cleanSamples.length >= 0.5
    ) {
      const probed = shortCjkCandidates.slice(0, 16);
      let nameHits = 0;
      let addressHits = 0;
      for (const sample of probed) {
        try {
          const spans = checkedSpans(await options.nerBackend.infer(sample), sample.length).filter(
            (s) => s.confidence >= 0.8 && !isLikelyNerFalsePositive(sample, s),
          );
          if (spans.some((s) => s.kind === 'NAME')) {
            nameHits += 1;
          } else if (spans.some((s) => s.kind === 'ADDRESS')) {
            addressHits += 1;
          }
        } catch {
          // Ignore single-sample NER inference error; fail closed in downstream gates
        }
      }
      if (nameHits >= 2 && nameHits / probed.length >= 0.4 && nameHits >= addressHits) {
        out.set(colName, 'NAME');
      }
    }
  }

  return out;
}
