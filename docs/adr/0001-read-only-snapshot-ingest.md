# ADR-0001：原始文件只读快照与接入拦截

- 状态：已采纳
- 日期：2026-12-04

## 背景

开放平台导出的"CSV"里混着改了后缀的 `.xls`、ZIP、HTML 错误页，还有 GB18030 编码和引号错乱的行。直接按 UTF-8 CSV 解析，要么报错中断，要么静默产出乱码和错位数据，而且后续任何修复都可能误改源文件。

## 决策

- 源文件只读，所有分析都在 SQLite 快照 `dataset` 上进行。
- 解析前先校验文件头魔数，命中 OLE2、ZIP、PDF、HTML 的直接拒绝，并给出转换建议。
- 先严格按 UTF-8 解码，失败再回退 `gb18030`。
- 语法损坏的行不丢弃，原样写入 `_malformed_rows`（行号、原文、错误原因）。

## 实现与验证

- [src/csv-loader.ts](../../src/csv-loader.ts)：魔数表 `OLE2_MAGIC` 等，`gb18030` 回退，`_malformed_rows` 建表。
- [tests/hardening.test.ts](../../tests/hardening.test.ts)："rejects OLE2 .xls, ZIP/XLSX, and HTML error pages"、"decodes GB18030 Chinese CSV"。
- [tests/workspace.test.ts](../../tests/workspace.test.ts)："isolates malformed rows, strips NUL bytes"。
