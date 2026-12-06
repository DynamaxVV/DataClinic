# DataClinic 文档索引

本目录按「架构设计 / 赛制与行业参考 / 路演与展示」三类组织，源码与可运行演示分别放在仓库根目录的 `src/`、`demos/` 与 `examples/`。

## 1. 架构与工程设计（`docs/architecture/`）

| 文档 | 说明 |
|---|---|
| [DATASETS.md](./DATASETS.md) | 全部 6 类数据集区分与使用边界（`data_hzdata` / `data_poster` / `data_extra` / `data` / `yamibo` / 合成样例） |
| [GOLDEN_SKELETON.md](./architecture/GOLDEN_SKELETON.md) | 目标骨架：统一契约与三出口、案卷状态机与乐观锁、守恒量残差闸门、分层隐私检测（含本地 NER）、AST 查询闸门与语义层、黄金场景与回放页；与 DESIGN.md 冲突时以此为准 |
| [contracts.md](./contracts.md) | 由 `src/contracts/` TypeBox 定义自动生成的契约清单（经 `npm run contracts:check` 校验） |
| [DESIGN.md](./architecture/DESIGN.md) | v0.3 核心架构设计：四层内核（L1–L4）、5 类封闭规则、回测飞轮、哈希链与 Local Studio 接口契约 |
| [REFERENCE_AND_ENHANCEMENTS.md](./architecture/REFERENCE_AND_ENHANCEMENTS.md) | 外部参考借鉴与架构加固：Magpie 脱敏机制（消歧/校验位/HMAC 假名/Fail-Closed）、DuckDB MCP 双重防绕过、灰度规则与竞品定位 |
| [EXTERNAL_PROJECTS_ANALYSIS.md](./architecture/EXTERNAL_PROJECTS_ANALYSIS.md) | 22 个同类开源参考仓（Shield for Data / Paracelsus / FinRet / DataFlow-Agent / Gatekeeper / WebMCP 等）源码级长板拆解与 v0.3.0 对照 |
| [adr/](./adr/README.md) | 架构决策记录（ADR-0001..0014）：只收已进入代码和测试的决策 |

## 2. 赛制、导师分享与原始备份（`docs/competition/`）

| 文档 | 说明 |
|---|---|
| [competition/README.md](./competition/README.md) | **赛事说明总览**：赛程节点、四大赛道、计分公式、奖项、提交要求与五场导师分享索引 |
| [第五元素赛制与流程.pdf](./competition/第五元素赛制与流程.pdf) | 赛方宣讲原始赛制与流程 PDF |
| [KEY_TAKEAWAYS.md](./competition/KEY_TAKEAWAYS.md) | 开营赛制硬节点、评分权重、导师日程与胡雷分享的公共数据现实判断及合规红线 |
| [第五元素创新赛开营与赛制说明_录音转写.md](./competition/transcripts/第五元素创新赛开营与赛制说明_录音转写.md) | 开营仪式、杭州人才基金介绍与赛制答疑原始转写备份 |
| [胡雷分享_文字稿.md](./competition/transcripts/胡雷分享_文字稿.md) | 杭数所胡雷关于公共数据授权运营、数据产权与三证协同分享原始文字稿备份 |
| [赵新华分享_完整转写稿.md](./competition/transcripts/赵新华分享_完整转写稿.md) | 赵新华律师关于 AI 监管合规、智能体进网管理、数据合规与知识产权分享完整文字转写稿 |
| [侯振宇分享_完整转写稿.md](./competition/transcripts/侯振宇分享_完整转写稿.md) | 侯振宇关于风险螺旋模型、Project Profile、多 Agent 编排与全自动交付实践完整文字转写稿 |
| [许崧分享_完整转写稿.md](./competition/transcripts/许崧分享_完整转写稿.md) | 许崧（老许）关于数字游民生态社区、创新者底层操作系统、四大补丁、黄金圈动机论、技术平权与杭州社区资源的完整文字转写稿 |

## 3. 路演与工程展示材料（`docs/showcase/`）

| 文档 | 说明 |
|---|---|
| [showcase/README.md](./showcase/README.md) | 路演 PPT、演示脚本（[demo-script.md](./showcase/demo-script.md)）、提交说明书（[submission-brief.md](./showcase/submission-brief.md)）、现状体检与风险提示（[READINESS_AUDIT.md](./showcase/READINESS_AUDIT.md)） |
| [showcase/DEMO_SAMPLES_AND_MCP_HUB.md](./showcase/DEMO_SAMPLES_AND_MCP_HUB.md) | 路线 B AI 边界与出域口径、赛方 `hzdata` 精确对账（46/47 命中）、路演核心标靶表与「补全版赛方数据 MCP 集」分层设计 |
| `assets/` | 矢量架构图（`architecture.svg`）与实表 Local Studio 多视角实拍图（浅色直方图、Step-3 红盾拦截、投屏暗色、390px 移动端） |

## 4. 根目录核心索引文件

- [README.md](../README.md)：项目总览、目录结构、运行命令与当前实测基线
- [AGENTS.md](../AGENTS.md)：协作 Agent 工程约定与边界说明
- [HANDOFF.md](../HANDOFF.md)：最新进展、波次完成矩阵与一键回归命令
- [DECISIONS.md](../DECISIONS.md)：跨波次关键架构与工程决策备忘
- [PROJECTS.md](../PROJECTS.md)：DataClinic、Yamibo 数据清理与第五元素创新赛三项目分工
- [CHANGELOG.md](../CHANGELOG.md)：版本变更记录
