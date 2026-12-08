# 路演与工程展示材料

本目录汇总对外提交、路演答辩与离线模型评测交付物；可复现的演示脚本与最小样例分别位于仓库根目录的 [demos/](../../demos/README.md) 与 [examples/](../../examples/README.md)。

## 交付物清单

| 文件 / 子目录 | 用途 | 对应场景 |
|---|---|---|
| [submission-brief.md](./submission-brief.md) | **参赛项目说明书**：完整涵盖数据来源、四层架构边界、四层隐私保护、四步商业演进与全量实测核验数据 | 赛事最终作品文档提交 |
| [gallery-submission.md](./gallery-submission.md) | **展示墙（Gallery）图文稿**：面向评委与公众展区的精炼项目简介、封面动图与快速复现入口 | 赛事展区页面展示 |
| [OFFLINE_MODEL_EVAL_REPORT.md](./OFFLINE_MODEL_EVAL_REPORT.md) | **18 组模型与目录消融评测报告**：14 组云端脱敏/本地开源对照 + 4 组垂直模型重算 + 37MB 离线 CPU NER 真机实测与分档部署选型 | 模型部署选型依据与答辩数据支撑 |
| [DEMO_SAMPLES_AND_MCP_HUB.md](./DEMO_SAMPLES_AND_MCP_HUB.md) | **赛方数据集对账与多源 MCP 集设计**：路线 B 三层 AI 出域口径、46/47 赛方 `hzdata` 精确对账、路演标靶表矩阵 | 选表对账与跨团队 MCP 供数基线 |
| [public-data-proposal.md](./public-data-proposal.md) | **公共数据开放改进建议书**：基于 `hzdata` 全库 23,897 条目录与真实原表压测提炼的 AI 适配改进建议 | 参评特别建议奖 |
| [路演主讲稿](roadshow/dataclinic-roadshow.pdf) | **9 页现行路演稿**。也可 [下载单文件 HTML](roadshow/dataclinic-roadshow.html)，在本地浏览器打开，按方向键翻页，按 `N` 打开讲者备忘。 | 路演投屏 |
| [手动改表验真](roadshow/manual-table-verification.md) | 使用内置样例准备原件和副本，现场改一格并用同一凭单复验。 | 实机演示 |
| `pitch-deck/` | **参赛历史答辩稿**：[`dataclinic-pitch-deck.html`](./pitch-deck/dataclinic-pitch-deck.html)（零外链单文件互动路演 PPT：10 页主线 + 4 页 Q&A 备查，支持 `N` 键备忘、`P` 键 3 分钟快车道、`⌘K` Q&A 秒跳）与 [`dataclinic-pitch-deck.pdf`](./pitch-deck/dataclinic-pitch-deck.pdf)（14 页 16:9 矢量 PDF） | 历史 10 页主线与 4 页答辩存档。当前授权口径以 [仓库首页](../../README.md) 为准。 |
| `catalog/` | **目录预览表**：[`hzdata_catalog_overview.csv`](./catalog/hzdata_catalog_overview.csv)（全库总表预览）与 [`hzdata_patched_preview.csv`](./catalog/hzdata_patched_preview.csv)（48 套补全表预览），`utf-8-sig` 编码 | 用 Excel/Numbers/WPS 快速浏览选表 |
| `media/` | **展示视觉素材**：1600×900 展板封面、动图循环预览（`dataclinic-factory-loop.webp`）与 512×512 图标 | 展示墙与 README 配图 |
