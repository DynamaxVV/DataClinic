# DataClinic v0.3 工程决策记录（DECISIONS）

本文件记录 v0.3 黄金骨架重构过程中已拍板的跨波次工程决策，避免后续波次或接手模型重复讨论。

1. **归档分支**：完整 v0.2 历史现场已保留在本地分支 `archive/v0.2-legacy`（commit `5f1279a`，绝不推送远端）。
2. **基线清场**：`master` 移除 Observable 静态站（`ui/`、`src/ui-data.ts`、`observablehq.config.js`、`scripts/prepare-ui-cache.ts`）与负收益多 Agent 实验（`ma-lenses.ts`、`with-critic.ts`），仅保留 `non-ai` 与 `single` 策略及全部确定性闸门底座。
3. **ADR 编号续接**：`docs/adr/0001`–`0006` 已记录 v0.2 已实现能力；v0.3 新落地阶段（S0–S8）的 ADR 从 `0007` 起顺延编号，只记已进代码和测试的能力。
4. **TypeBox 导入约定**：项目已安装 `typebox@^1.1.24`（非旧包 `@sinclair/typebox`），契约模块统一从 `typebox` / `typebox/value` 导入并核验类型。
5. **共享缓存前置**：所有运行测试与生成工作区的命令必须先执行 `source /Volumes/E/cache-env.sh` 挂载 `/Volumes/ECache`，不得绕过共享缓存校验。
6. **兼容过渡策略**：S0 在新建 `src/contracts/`、`src/engine.ts`、`src/ingest/`、`src/surfaces/cli.ts` 时，保留现有 `src/csv-loader.ts`、`src/workspace.ts`、`src/sqlite-worker.ts`、`src/types.ts` 的兼容导出（re-export），确保既有 `tests/*.test.ts` 与后续未迁移模块在每个波次合入后始终全绿，等对应波次完成后再逐步收口。
7. **断点留痕机制**：每个波次派单前、Review 后、合入后立即更新 `HANDOFF.md` 并 commit，确保任何模型额度耗尽或会话切换时可直接从 `HANDOFF.md` 续跑。
8. **多格式接入、工作台无参启动与 MCP 开箱即用（方案一）**：`src/ingest/` 支持 `.xlsx`（纯 Node 零依赖多 Sheet OOXML 解析 + 防 Zip 炸弹）、`.tsv`、`.parquet`（复用 `@duckdb/node-api` 内置 parquet 扩展）与现有 `.csv`/`.jsonl`，并保留按声明扩展名校验魔数的防伪装铁律（伪装成 `.csv` 的 `.xls`/`.xlsx` 仍按 `GC-001` 严格拦截；正规 `.xls` 给出清晰转存提示而不引入带旧 CVE 的 `xlsx@0.18.5`）；Local Studio 支持无参一键启动（`npm run studio` / `npm start`）、网页拖拽/本机路径/历史任务开表与多 Sheet 切换；MCP 配置统一经 `src/mcp/config-snippet.ts` 使用 `<repo>/node_modules/.bin/tsx` 生成跨目录即贴即用 JSON，同时保持 `GET /api/state` 脱敏占位并新增受 `X-Studio-Token` 保护的 `GET /api/mcp-config`。
9. **确定性探针的保守自动化边界与两层治理分层**：
   - **两层切分**：数据异常按确定性切为两层——① **无歧义结构与数学铁律**（总量仅 8–10 类：文件魔数、编码回退、全空列、全业务列精确重复、无真小数且含非零整数的 `.0` 归一、校验位硬核验），通过严密前置条件与真实脏表回归压测做到 Day 1 接近 0 误杀，方可发 `AUTO_APPROVED` 通行证；② **带业务语义的灰区**（高歧义单字 `"无"`/`"-"`/`"/"`、连续列 `0` 占位、疑似主键与外键/复合键粒度、查询期混指标 `metric-mix`、含多值状态的软删除/CDC 列），事前穷举或黑盒后训练均不可靠，Day 1 一律退回 `hold_for_human`（只取证告警，绝不自动改表或大比例自动隔离），并允许人工在 Studio 中覆写机器默认决策。
   - **AI 受控定位**：大模型不直接改表，仅承担两项任务——脱敏单 Agent 发现固定探针覆盖不到的长尾跨列隐式约束（只输出 SQL 选择器交人工复核）；规则飞轮 `distill` 将一句自然语言驳回理由转译为封闭规则草案，经历史账本回测 0 矛盾后入库，从第 2 批/第 2 分片起 0 Token 自动复诊。
   - **常规回归护栏**：探针或状态机改动后须加跑多套真实开放表只读全量扫描，防止玩具测试漏出的边界假设演变为实际数据误杀。
10. **零外依原生桌面壳选型（Swift + WKWebView，非 Electron）**：桌面端复用 Local Studio 现有回环 HTTP+SSE 架构，macOS 采用零第三方依赖 Swift + AppKit + `WKWebView` 打包 `dist/DataClinic.app`（Windows 配套零依赖 `.bat`/`.ps1` 启动器），通过独立 `-pgid` 进程组收尾、`WKNavigationDelegate`/`WKDownloadDelegate` 回环限制与原生打开/保存/打印桥接保障隔离；暂不引入 Electron，避免安装包膨胀及维护两套 IPC 状态机。
11. **引导式「现场主舞台」全部对接实时接口**：Studio 首页采用 20px/100px 暖色绘图纸视觉体系，默认提供「一键载入现场演示病例」与 5 步对比舞台，所有健康分、脱敏 `maskedToken` 芯片、编译 409、AI 拦截 `QUERY_REJECTED`、`outbound_bytes` 与防篡改演练全部来自实时 `/api/*` 返回，禁止前端硬编码演示假数字，并保持零外链、零 `innerHTML`、严格 CSP。
12. **国产办公交付包兼容边界**：面向上下游非技术接收方的标准交付物固定为纯 Node 零依赖三表 `.xlsx`（WPS/Excel 直接打开）+ 公式转义 `UTF-8-BOM .csv` + 零外链可打印离线 `replay.html`（内置纯 JS FIPS 180-4 SHA-256 校验兜底）；含原表底层镜像 `raw_immutable_snapshot` 的 `verified_gate.duckdb` 仅保留在持有方受控环境内通过只读 MCP 暴露 `clean_verified_view`。
13. **模型与内网默认策略**：全仓代码与商业化交付手册默认采用 `--mode offline`（37MB 本地 CPU ONNX NER + 确定性规则），联网模式下通过端点白名单强制仅放行回环/内网私有网关与境内合规模型端点，不含境外默认配置与本机绝对路径硬编码。
