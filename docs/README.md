# DataClinic 文档索引

本目录按「架构与契约 / 商业化与交付 / 路演与评测展示」三类组织，源码、工作台与可运行演示分别位于仓库根目录的 `src/`、`studio-next/`、`desktop/`、`demos/` 与 `examples/`。

## 1. 架构与工程契约（`docs/architecture/` · `docs/adr/`）

| 文档 | 说明 |
|---|---|
| [DATASETS.md](./DATASETS.md) | 数据集分类与使用边界（`data_hzdata` / `data_poster` / `data_extra` / `data` / 合成样例） |
| [GOLDEN_SKELETON.md](./architecture/GOLDEN_SKELETON.md) | 架构唯一事实源：统一契约与多出口门面、案卷状态机与乐观锁、守恒量残差闸门、四层隐私检测（含本地 NER）、AST 查询闸门与多维语义层、黄金场景与离线回放页 |
| [contracts.md](./contracts.md) | 由 `src/contracts/` TypeBox 定义自动生成的契约清单（经 `npm run contracts:check` 校验） |
| [DESIGN.md](./architecture/DESIGN.md) | v0.3 历史重构基线设计稿：四层内核（L1–L4）、5 类封闭规则、回测飞轮与哈希链设计演进（现行实现以 `GOLDEN_SKELETON.md` 为准） |
| [adr/](./adr/README.md) | 架构决策记录（ADR-0001..0014）：只收录已进入代码与自动化测试的工程决策 |

## 2. 商业化与离线交付（`docs/commercial/`）

| 文档 | 说明 |
|---|---|
| [CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md](./commercial/CHINA_MONETIZATION_AND_DELIVERY_MANUAL.md) | 四步商业化演进路径（开源信任底座 → 迷你 FDE 微型前场部署 → 可计量 Streamable HTTP MCP 供数网关 → 海外桌面买断 Pro 版）、物理断网交付 SOP 与国产模型分级选型 |

## 3. 路演、模型评测与提交材料（`docs/showcase/`）

| 文档 | 说明 |
|---|---|
| [showcase/README.md](./showcase/README.md) | 路演与展示材料总览 |
| [showcase/submission-brief.md](./showcase/submission-brief.md) | 参赛项目说明书（数据来源、架构边界、四层隐私保护、四步商业演进与全量实测证据） |
| [showcase/gallery-submission.md](./showcase/gallery-submission.md) | 赛事展示墙（Gallery）精炼图文提交稿 |
| [showcase/OFFLINE_MODEL_EVAL_REPORT.md](./showcase/OFFLINE_MODEL_EVAL_REPORT.md) | 18 组云端脱敏/本地开源模型与目录消融评测报告 + 37MB 离线 CPU NER 真机实测 |
| [showcase/DEMO_SAMPLES_AND_MCP_HUB.md](./showcase/DEMO_SAMPLES_AND_MCP_HUB.md) | 路线 B AI 边界与出域口径、赛方 `hzdata` 精确对账（46/47 命中）、路演标靶表与多源 MCP 数据集设计 |
| [showcase/public-data-proposal.md](./showcase/public-data-proposal.md) | 《关于提升公共数据开放可用性与 AI 适配质量的改进建议》（基于 23,897 条目录与真表实测） |
| `showcase/pitch-deck/` | 零外链单文件路演演示文稿（`dataclinic-pitch-deck.html`）与 16:9 矢量 PDF（`dataclinic-pitch-deck.pdf`） |
| `assets/` | 矢量架构图（`architecture.svg`）与工作台多视角实拍截图 |

## 4. 根目录核心索引文件

- [README.md](../README.md)：项目总览、目录结构、运行命令与 `v0.4.0` 实测基线
- [studio-next/README.md](../studio-next/README.md)：默认 `DataClinic Next` 可视化治数工作台架构与启动指南
- [desktop/README.md](../desktop/README.md)：macOS / Windows 原生桌面端构建与使用说明
- [demos/README.md](../demos/README.md)：4 套端到端实表对比演示脚本
- [examples/README.md](../examples/README.md)：最小脱敏样例、行业预置规则与 5 类客户端 MCP 配置模板
- [CHANGELOG.md](../CHANGELOG.md)：版本变更记录
