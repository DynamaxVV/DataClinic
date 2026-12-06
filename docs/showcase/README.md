# 路演与工程展示文档（预留区）

本目录用于存放非代码类的对外展示材料；可复现的演示脚本与数据样例放在仓库根目录的 [demos/](../../demos/README.md)。

> **赛内提交规则**：本目录所有对外提交与路演材料均以 DataClinic 自身方案与实测结果呈现，不写外部项目借鉴与参考出处；参考项目吸收与开源致谢留待赛后处理。

## 预留交付物清单

| 文件 / 子目录 | 用途 | 对应目标 |
|---|---|---|
| [DEMO_SAMPLES_AND_MCP_HUB.md](./DEMO_SAMPLES_AND_MCP_HUB.md) | **已定稿**：路线 B 三层 AI 与出域口径、46/47 赛方 `hzdata` 精确对账、路演标靶表矩阵与「补全版赛方数据 MCP 集」设计 | 开发选表、路演弹药与赛场互助 MCP 基线 |
| [NARRATIVE_AND_OPC_STRATEGY.md](./NARRATIVE_AND_OPC_STRATEGY.md) | **内部校准定稿**：信源分级红线、两轮证伪清单（红队审校 + 互联网生态定价实证）、OPC 先后演进路径（开源底板 → 国内迷你 FDE → 出海买断）、五评委对位与 5 分钟单线骨架 | 重写提交说明书/讲稿、做 PPT 与 Q&A 拆弹基准（内部底稿，不直接外传） |
| [READINESS_AUDIT.md](./READINESS_AUDIT.md) | **已成稿**：现状核验、P0 缺陷与修复记录、残余风险提示及 P1/P2 行动建议 | 提交前自查排雷与风控口径对齐 |
| [OFFLINE_MODEL_EVAL_REPORT.md](./OFFLINE_MODEL_EVAL_REPORT.md) | **已成稿**：DataClinic v2 净化基准全量评测报告（14 组云端脱敏/本地开源对照＋4 组垂直模型重算＋37MB 离线 CPU NER＋宽表预算修复复盘与分档部署选型） | 模型部署选型依据、路演答辩数据支撑与工程基线留档 |
| `catalog/` | **已生成**：[`hzdata_catalog_overview.csv`](./catalog/hzdata_catalog_overview.csv)（23,898 行全库总表预览）与 [`hzdata_patched_preview.csv`](./catalog/hzdata_patched_preview.csv)（48 套本地补全表预览），`utf-8-sig` 编码 | 供自己与其他队伍用 Excel/Numbers 快速浏览选表 |
| `pitch-deck/` | **已生成**：[`dataclinic-pitch-deck.html`](./pitch-deck/dataclinic-pitch-deck.html)（443 KB 零外链交互式路演演播台，6 幕 18 步 + Hover 溯源 + `⌘K` 秒跳）与 [`dataclinic-pitch-deck.pdf`](./pitch-deck/dataclinic-pitch-deck.pdf)（11 页无边距 16:9 矢量提交版 PDF） | 12 月 7 日 22:00 提交 + 12 月 8 日 5 分钟/3 分钟路演 |
| [demo-script.md](./demo-script.md) | **已成稿**：现场演示逐分钟操作脚本、Q&A 预案与三级断网兜底方案 | 防止现场翻车、控制节奏在 5 分钟内 |
| [public-data-proposal.md](./public-data-proposal.md) | **已成稿**：《关于提升公共数据开放可用性与 AI 适配质量的改进建议》（附 `hzdata` 全库 23,897 条与 47 套原表实测铁证） | 参评**特别建议奖**（可与主奖项叠加） |
| [submission-brief.md](./submission-brief.md) | **已成稿**：12 月 7 日 22:00 最终提交文本（含赛道三要求的数据来源、方案边界与隐私保护） | 官方提交硬门槛 |
| `media/` | 界面截图、AI 翻车对比录屏、篡改验真终端截图 | README 展示与 PPT 配图 |
