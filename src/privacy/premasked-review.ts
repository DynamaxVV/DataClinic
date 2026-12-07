import type { PiiKind } from "../contracts/privacy.js";
import type { VerifiedFinding, Workspace } from "../types.js";
import { columnKind, isMaskedValue, isStrongMaskedValue } from "./detectors/column-rules.js";

export const PREMASKED_PRIVACY_REVIEW_PREFIX = "privacy-premasked-";

export interface PremaskedSensitiveColumn {
  column: string;
  kind: PiiKind;
  distinctNonEmpty: number;
  weakMaskCount: number;
  sampleValues: string[];
  sampleRows: Record<string, unknown>[];
}

function quoteSqliteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function isPremaskedPrivacyReviewFindingId(id: string): boolean {
  return id.startsWith(PREMASKED_PRIVACY_REVIEW_PREFIX);
}

export function premaskedPrivacyReviewFindingId(column: string): string {
  return `${PREMASKED_PRIVACY_REVIEW_PREFIX}${column}`;
}

function privacyKindLabel(kind: PiiKind): string {
  switch (kind) {
    case "PHONE":
      return "电话";
    case "NAME":
      return "姓名";
    case "ID_CARD":
      return "身份证号";
    case "BANK_CARD":
      return "银行卡号";
    case "EMAIL":
      return "邮箱";
    case "ADDRESS":
      return "地址";
    case "ACCOUNT":
      return "账号";
    default:
      return "个人敏感信息";
  }
}

async function loadMaskedSampleRows(
  ws: Workspace,
  column: string,
): Promise<Record<string, unknown>[]> {
  const quoted = quoteSqliteIdent(column);
  const sampled = await ws.query(
    `SELECT MIN(_row_id) AS _row_id, ${quoted} FROM dataset ` +
      `WHERE ${quoted} IS NOT NULL AND TRIM(CAST(${quoted} AS VARCHAR)) <> '' ` +
      `GROUP BY ${quoted} ORDER BY MIN(_row_id) LIMIT 5`,
    5,
  );
  return sampled.rows;
}

/**
 * Find header-level PII columns whose full non-empty value set is already
 * masked. This is intentionally a full DISTINCT scan, not a sample.
 * Mask strength does not decide whether a human sees the case; it is only
 * surfaced in the rationale. Release stays human-only.
 *
 * If the scan is truncated, we fail closed and do not create a review finding.
 */
export async function findPremaskedSensitiveColumns(
  ws: Workspace,
  options: { skipColumns?: Iterable<string>; maxDistinctValues?: number } = {},
): Promise<PremaskedSensitiveColumn[]> {
  const skip = new Set(Array.from(options.skipColumns ?? [], (c) => c.toLowerCase()));
  const maxDistinctValues = options.maxDistinctValues ?? 100_000;
  const out: PremaskedSensitiveColumn[] = [];

  for (const col of ws.profile.columns) {
    const column = col.name;
    if (!column || column === "_row_id" || column === ws.profile.primaryKey) continue;
    if (skip.has(column.toLowerCase())) continue;
    const kind = columnKind(column);
    if (!kind) continue;

    const quoted = quoteSqliteIdent(column);
    const result = await ws.query(
      `SELECT DISTINCT CAST(${quoted} AS VARCHAR) AS v FROM dataset ` +
        `WHERE ${quoted} IS NOT NULL AND TRIM(CAST(${quoted} AS VARCHAR)) <> ''`,
      maxDistinctValues + 1,
    );
    if (result.truncated) continue;

    const values = result.rows
      .map((row) => (row.v === null || row.v === undefined ? "" : String(row.v).trim()))
      .filter(Boolean);
    if (values.length === 0) continue;
    if (!values.every((value) => isMaskedValue(value))) continue;

    out.push({
      column,
      kind,
      distinctNonEmpty: values.length,
      weakMaskCount: values.filter((value) => !isStrongMaskedValue(value)).length,
      sampleValues: values.slice(0, 5),
      sampleRows: await loadMaskedSampleRows(ws, column),
    });
  }

  return out;
}

export async function findPremaskedPrivacyReviewFindings(
  ws: Workspace,
  options: { skipColumns?: Iterable<string>; maxDistinctValues?: number } = {},
): Promise<VerifiedFinding[]> {
  const discovered = await findPremaskedSensitiveColumns(ws, options);
  const pk = quoteSqliteIdent(ws.profile.primaryKey);

  return discovered.map((item) => {
    const weakness =
      item.weakMaskCount > 0
        ? `其中 ${item.weakMaskCount} 个是弱掩码（露出的字符不少于遮住的字符）。`
        : "未发现弱掩码。";
    return {
      id: premaskedPrivacyReviewFindingId(item.column),
      kind: "constraint_ref",
      tier: "deterministic",
      severity: "medium",
      columns: [item.column],
      title: `列「${item.column}」已整列掩码，交付时保留还是删除？`,
      selector: {
        type: "sql",
        query: `SELECT ${pk} FROM dataset`,
      },
      rootCause:
        `列名命中${privacyKindLabel(item.kind)}类隐私规则。系统检查了整列 ${ws.profile.rowCount} 行，` +
        `共有 ${item.distinctNonEmpty} 个不同的非空值，全部带星号掩码；${weakness}` +
        "这些值仍可能保留前后若干位，无法仅凭掩码证明已经不可识别。",
      suggestion:
        "默认保持“剥离”：最终视图中删除整列。只有确认这些掩码符合你的外发要求时，才选择“确认放行”。" +
        (item.weakMaskCount > 0 ? "当前弱掩码较多，通常不建议放行。" : ""),
      affectedCount: ws.profile.rowCount,
      affectedRatio: 1,
      matchedIds: [],
      sampleRows: item.sampleRows,
      counterExamples: [],
      counterExampleRows: [],
      routingGate: "hold_for_human",
      premaskedReview: {
        column: item.column,
        kind: item.kind,
        distinctNonEmpty: item.distinctNonEmpty,
        weakMaskCount: item.weakMaskCount,
        sampleValues: item.sampleValues,
      },
    } satisfies VerifiedFinding;
  });
}

export { isPremaskedPrivacyReviewFindingId };
