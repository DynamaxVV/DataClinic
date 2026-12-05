# 三个项目总览

整理日期：2026-12-05（DataClinic 主干按 v0.3 黄金骨架状态更新；Yamibo 与第五元素创新赛章节保留 2026-12-01 盘点记录，未重新访问生产环境）。

## 项目分工

| 项目 | 负责什么 | 从哪里开始 |
|---|---|---|
| [DataClinic](README.md) | 通用表格诊断、修复试算、冲突隔离、DuckDB 编译与只读 MCP 供数 | 本项目 README；`src/cli.ts`；`runs/parking-lot-gate/` |
| [Yamibo 数据清理](../Yamibo数据清理/README.md) | 漫画区系列归属与标题解析专项清洗、变更集导出、远端执行与漂移处理 | README 第 5 节；[清洗日志](../Yamibo数据清理/docs/CLEANING_LOG.md) |
| [第五元素创新赛](../第五元素创新赛/README.md) | 参赛定位、路演与问答材料、开放数据及预扫记录 | 竞赛 README；[改造方案](../第五元素创新赛/第五元素-DataClinic现状审计与可信数据闸门改造方案.md) |

三者分别承担工具、实际业务案例和参赛材料。Yamibo 清理器会只读使用 DataClinic 的 Bangumi 索引；两者的插件接口和执行流程各自维护，不能直接互换。竞赛数据供 DataClinic 做诊断和演示，诊断产物留在 DataClinic 的 `runs/`。

## DataClinic：v0.3 黄金骨架已闭环并推送主分支

- `package.json` 当前版本仍为 `0.2.0`（待正式发版时再统一升号），包含 `diagnose`、`gate`、`verify`、`verify:export`、`studio`、`mcp`、`bench`、`eval` 与 `contracts:check` 入口；旧 Observable 工作台（`ui/`）及 `ma-lenses`/`with-critic` 已归档至本地 `archive/v0.2-legacy` 分支并从主干移除。
- 已落地并过跨家族代码审查与全量验证（`contracts:check` 通过、`typecheck` 0 错误、`npm test` **105/105**、`npm run eval` **9/9** + 54 条对抗 SQL、Local Studio 与离线 `replay.html` 视觉验收 **PASS**）：TypeBox 统一契约与引擎门面、DuckDB AST 五道关与语义层、案卷状态机乐观锁与 5 算子守恒残差证明、四层隐私检测 + HMAC 假名 + Fail-Closed 出域闸门、5 类封闭规则飞轮、流式表内容哈希链与物理隔离独立验真、零依赖 Local Studio HTTP+SSE 审查台与单文件离线 `replay.html`。
- 赛方 `hzdata` 真实原表（只读）已完成魔数拦截（镇海区）、GB18030 解码与独立验真（江山市）、自动脱敏/去空列与独立验真（浙江省中外合作办学）以及 2,000 行专利阴性防误杀（零误报）验证，详情见 [HANDOFF.md](HANDOFF.md)。
- 历史 v0.2 停车场闸门留存摘要（`runs/parking-lot-gate/gate_summary.md`）：原始 **2,479** 行，供数视图 **2,421** 行，冲突隔离 **58** 行，健康度 **64.3 / C**（仍有 1 项开放时间待裁决）。`plugins/yamibo/gold.jsonl` 是评测用黄金集，不是 Yamibo 全量生产清洗结果。
- `master` 分支已推送至 GitHub 远端 `DynamaxVV/DataClinic`；本地归档分支 `archive/v0.2-legacy` 不推送。

常用入口：

```bash
cd /Users/vv/Code/DataClinic
source /Volumes/E/cache-env.sh
npm run contracts:check && npm run typecheck && npm test && npm run eval
npm run studio -- --run runs/demo-gate --source /path/to/data.csv
```

`src/`、`golden/`、`plugins/`、`tests/` 放实现与验证代码；`runs/` 放诊断、评测和闸门产物；可重建缓存按项目约定放 E 盘。

## Yamibo：三轮专项清洗已有执行记录

| 轮次 | 导出目录 | 指令数 | 留存结果 |
|---|---|---:|---|
| 系列归属 | [handoff/manifest.json](../Yamibo数据清理/handoff/manifest.json) | 7,777 | 另有 183 条跳过记录；历史漂移处理见清洗日志和执行账本 |
| 标题解析 | [handoff_title/manifest.json](../Yamibo数据清理/handoff_title/manifest.json) | 1,794 | 正式执行报告记载 1,794 PASS；35 条跳过 |
| 抽检与尾部收口 | [handoff_tail/manifest.json](../Yamibo数据清理/handoff_tail/manifest.json) | 387 | 正式执行报告记载 342 PASS、45 幂等跳过、0 漂移冲突；53 条跳过 |

[清洗日志](../Yamibo数据清理/docs/CLEANING_LOG.md)记录的三轮验收终态：漫画区总系列 **20,053**，已确认 **20,000（99.7%）**，待审 **53**，非跳过待审残留为 0。这是历史验收水位，线上持续入库后的当前数字需要另行只读核验。

- `src/core/`：案件队列、账本、模型调用和流水线。
- `plugins/yamibo/`：系列归属；`plugins/yamibo-title/`：标题解析。第一轮禁止改标题解析的边界仅适用于系列插件。
- `src/remote/`：远端执行与漂移处理；`src/ui/`：Hall-A 控制台。
- 根目录 CSV：输入快照与筛查中间表；`work/`：SQLite 账本、快照与执行报告；三个 `handoff*` 目录：各轮交付物；`archive/`：早期方案。
- 当前目录没有 `.git`，也不在父级 Git 仓库内。代码和产物的备份、版本管理需要单独安排；本次未初始化仓库。

## 第五元素创新赛：材料齐全，入口需要按当前实现读取

- 根目录存放概念稿、战略档案、口径校准、评委问答、案例和历史审计方案；以 [README](../第五元素创新赛/README.md) 为索引。
- 2026-11-18 的审计方案是当时的缺口与目标记录。DataClinic 当前已有后续实现，不能照搬其中“尚未实现”的结论作为现状，也不能据此认定所有目标均已完成。
- 当前参赛范围聚焦数据质量诊断、修复试算、冲突隔离与受控供数。三证的登记认定由主管体系负责，DataClinic 不对三证或申请材料作评估、评分或过审判断。
- 当前目录有 `data/` **99 个 CSV**、`data_poster/` **23 个 CSV + 1 个原始数据 JSON**（另有元数据目录 JSON）、`data_extra/` **57 个 CSV**。文件数是目录清点，不代表重新核实了全部行数或来源。
- `data_poster/` 收录赛事海报点名示例对应的 18 套省平台原表，可用于赛前预演。24 个数据文件均与本地目录记录的 SHA-256 一致，是否与组委会 10 月 6 日快照逐文件一致仍待核对。
- 旧文档中的 `data_sample/` 当前不存在；旧停车场样本、定点医疗名单及小微企业第 01 分片均未在本工作区找到，旧“100 分片 / 500 万行”不能直接代表当前文件完整性。
- 当前 DataClinic 演示使用 `data_extra/01_精选必补包/数据集-跨表-拱墅区城管局停车场基本信息.csv`，与旧文档中 10,208 行的停车场样本分开记录。
- Git 有初始基线提交；审计方案文件当前未跟踪。

## 后续优先级

1. 填充 `demos/` 与 `examples/` 目录下的路演一键对比脚本（AI 翻车 vs MCP、规则飞轮跨分片、哈希链篡改验真）及最小脱敏样例与 MCP 客户端配置模板。
2. 按当前 v0.3 Data Gate 实现校准参赛路演 PPT 与评委问答口径；已有实现、实表验收和后续规划分开写。
3. 按需推进 `AstrLink Guard` ONNX 权重包集成与 `plugins/export-adapters/` 合规文书导出插件。
4. 为 Yamibo 代码建立明确的版本与备份入口，保留原始快照、SQLite 账本及三轮交付物。

本次只整理文档入口和本地状态，不移动数据、账本、源码或运行产物。
