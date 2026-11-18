# 变更日志

## 待定版本

- **Feature**：基于 Node.js 内置 `node:sqlite` 与 `worker_threads` 实现只读表格诊断工作区，支持大表分块导入、多列自动建索引、畸形 CSV/JSONL 行旁路隔离（`_malformed_rows`）、笛卡尔自连接拦截与 E 盘快照增量缓存（`:v2`）。
- **Feature**：实现 `non-ai`、`single`、`lenses`（字段 / 拓扑 / 外部参考三视角）与 `withCritic`（头中尾 12 行分层抽样 + `PASS` / `NARROW` / `DOWNGRADE` / `REJECT`）可插拔诊断策略，支持提交宽限轮、参数自动归一、网关瞬时故障指数退避重试及五要素全量核验报告（Markdown + JSON）。
- **Feature**：提供 `bench` 多策略黄金集评测命令（支持 `--resume` 断点续跑与 `--critic-model` 覆盖），统计 Precision、Recall、F1、干净样本误报率、Cohen's κ、耗时与 Token 消耗。
- **Feature**：新增 `yamibo` 领域插件，包含 forum_noise 噪声词表、Bangumi Archive 漫画子集离线构建脚本（425,126 条条目）与 `lookup_manga_ref` 检索工具，并收敛为「`series_id` 漏并拆碎与错并混桶」诊断规则及 100 条人工核验黄金集 `plugins/yamibo/gold.jsonl`。
