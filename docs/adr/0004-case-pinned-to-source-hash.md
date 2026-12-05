# ADR-0004：案卷绑定源文件哈希

- 状态：已采纳
- 日期：2026-12-04

## 背景

人工裁决是针对某一版数据做的。源文件换了一版，旧裁决里的主键和行数可能已经对不上；如果照样执行，就会把错误的修复用到新数据上。

## 决策

- 每个案卷 `GateCaseFile` 和整个裁决清单都记录 `sourceSha256`。
- 执行裁决或复用已有报告前，重算当前数据的哈希；不一致直接报 `SOURCE_HASH_DRIFT` 并拒绝执行。
- 人工裁决追加写入 `golden_regression.jsonl`，供以后回测使用。

## 实现与验证

- [src/state-machine.ts](../../src/state-machine.ts)：清单级和案卷级的 `SOURCE_HASH_DRIFT` 检查。
- [src/cli.ts](../../src/cli.ts)：`gate --report` 复用报告时的哈希比对。
- [tests/duckdb-mcp-gate.test.ts](../../tests/duckdb-mcp-gate.test.ts)："Stale source_sha256 must throw SOURCE_HASH_DRIFT"。

## 已知局限

目前只绑定了源文件哈希，没有绑定案卷自身的版本。同一份数据上两次并发裁决，后一次会静默覆盖前一次。补救方案（caseVersion 乐观锁）见黄金骨架第 4.2 节，落地后另写 ADR。
