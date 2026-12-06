import path from "node:path";
import type { TableFormat, TableSourceInspection } from "../types.js";

export const SUPPORTED_TABLE_EXTENSIONS = [
  ".csv",
  ".tsv",
  ".jsonl",
  ".ndjson",
  ".xlsx",
  ".parquet",
] as const;

export function isSupportedTableExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return (SUPPORTED_TABLE_EXTENSIONS as readonly string[]).includes(ext);
}

export function detectDeclaredTableFormat(sourcePath: string): TableFormat {
  const ext = path.extname(sourcePath).toLowerCase();
  if (ext === ".tsv") return "tsv";
  if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";
  if (ext === ".xlsx") return "xlsx";
  if (ext === ".parquet") return "parquet";
  return "csv";
}

/**
 * Inspect a local tabular source without loading all rows.
 * Full magic-byte validation and XLSX sheet discovery are implemented in ingest formats.
 */
export async function inspectTableSource(sourcePath: string): Promise<TableSourceInspection> {
  const absSource = path.resolve(sourcePath);
  const format = detectDeclaredTableFormat(absSource);
  return {
    sourcePath: absSource,
    format,
    sheets: [],
  };
}
