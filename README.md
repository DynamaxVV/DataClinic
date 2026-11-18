# DataClinic

只读、可插拔的表格数据质量诊断 CLI 工具，面向 CSV / JSONL 表格的发布前自检、结构与语义缺陷排查，以及多诊断策略横向对比。

## 核心设计

- **零额外原生依赖的只读沙箱**：基于 Node.js 内置 `node:sqlite` 与 `worker_threads` 池解析表格并固化只读快照（自动为非高唯一度分组列构建最多 14 个索引），开启 `PRAGMA query_only = ON` 与 `?mode=ro`；畸形引号或列数错位行旁路隔离进 `_malformed_rows` 表，精准拦截同块双扫描与关联子查询全表扫的笛卡尔自连接，同时放行合法 `GROUP BY / CTE / IN` 回查。
- **确定性基线 + 多视角诊断策略**：支持 `non-ai`（确定性规则扫描）、`single`（单 Agent）、`lenses`（`lens-field` 字段污染与格式漂移 / `lens-topology` 跨行实体拓扑与算术约束 / `lens-reference` 外部参考对齐三路并行）以及 `+critic` 独立对抗证伪（头中尾 12 行分层抽样 + `PASS` / `NARROW` / `DOWNGRADE` / `REJECT` 裁决，探索轮结束后预留 2 轮只读提交宽限与网关瞬时故障退避重试）。
- **无幻觉五要素报告**：智能体仅输出定位口径（`SELECT <主键>` SQL 或主键集合）与归因假设，由系统在 SQLite 中全量回算受影响行数并抽取样本，输出 Markdown 与 JSON 报告，禁止模型手编统计数字。
- **插件化领域扩展**：通过 `DiagnosticPlugin` 挂载外部参照表或 SQLite 知识库、注册领域检索工具，并补充领域确定性规则；当前内置 `yamibo`（Lily/Yamibo 漫画区元数据清洗 + Bangumi 离线 425k 条目对照索引）。
- **E 盘共享构建缓存**：快照与参考表索引默认按文件路径、大小、mtime 与插件版本哈希缓存在 `/Volumes/E/cache/DataClinic/`（通过 `CRAFT_CACHE_ROOT` 或 `/Volumes/E/cache` 校验，未挂载时显式报错不静默落盘内置磁盘）。

## 目录结构

```text
DataClinic/
├── src/
│   ├── cli.ts              # diagnose / bench CLI 入口
│   ├── bench.ts            # 黄金集 Precision / Recall / F1 / FPR / Cohen's κ 评测器
│   ├── workspace.ts        # 只读 SQLite 工作区、Worker 池与五要素核验器
│   ├── csv-loader.ts       # 流式 CSV/JSONL 解析与 _malformed_rows 旁路隔离
│   ├── sqlite-worker.ts    # 只读查询执行器与笛卡尔扫描拦截
│   ├── cache.ts            # /Volumes/E/cache/DataClinic 快照与参考表缓存
│   ├── llm.ts              # pi-ai / pi-agent-core 有界推理与尾轮提示封装
│   ├── merger.ts           # 按列交集与命中集合重合度归并多路病灶
│   ├── reporter.ts         # Markdown / JSON 诊断报告生成与基线 diff
│   ├── trace.ts            # JSONL 执行轨迹记录
│   └── strategies/         # non-ai / single-agent / ma-lenses / with-critic
├── plugins/
│   └── yamibo/
│       ├── index.ts        # yamibo 插件入口与 lookup_manga_ref 工具
│       ├── gold.jsonl      # 100 条人工核验系列分组评测集
│       ├── data/           # forum_noise.csv 噪声词表 & bangumi_manga.sqlite
│       └── scripts/prep-bangumi.ts
└── tests/                  # workspace 与 critic 契约测试
```

## 快速上手

先挂载共享缓存并执行类型检查与测试：

```bash
source /Volumes/E/cache-env.sh
npm install
npm run typecheck
npm test
```

### 1. 构建 Yamibo 离线 Bangumi 索引（一次性）

从 Bangumi Archive 抓取最新全量归档至 `/Volumes/E/cache/DataClinic/bangumi-dump/` 并裁剪生成漫画子集索引 `plugins/yamibo/data/bangumi_manga.sqlite`（425,126 条条目，约 208.4 MB）：

```bash
npm run prep:bangumi
```

### 2. 运行单表质量诊断（`diagnose`）

```bash
# 仅确定性扫描
npm run diagnose -- /path/to/data.csv --strategy non-ai --out runs/check-nonai

# 三视角并行 + 独立 Critic 证伪（可注入业务目标与忽略字段）
npm run diagnose -- /path/to/data.csv \
  --strategy lenses+critic \
  --model opencode-go/deepseek-v4.1-flash \
  --critic-model antigravity/gemini-3.8-flash \
  --goal "政务停车场数据上架前质量自检：重点核查主键有效性、同一物理停车场跨记录静态属性自相矛盾等" \
  --out runs/parking-lot
```

常用参数：`--plugin <name>`、`--pk <col>`、`--baseline <prev.json>`、`--ignore <col1,col2>`、`--critic-model <id>`、`--max-turns <n>`、`--cache-dir <dir>`、`--resume`（`bench` 断点续跑）。

### 3. 多策略横向对比评测（`bench`）

```bash
npm run bench -- /path/to/manga-forum30-full.csv \
  --plugin yamibo \
  --gold plugins/yamibo/gold.jsonl \
  --strategies non-ai,single:deepseek,single:gemini,single+critic,lenses+critic \
  --critic-model opencode-go/glm-5.3-flash \
  --goal "聚焦漫画区(forum_id=30)系列分组(series_id)准确性诊断..." \
  --out runs/yamibo-bench
```

## 实测表现

### 数据集 1：拱墅区城管局停车场基本信息（2,479 行 × 30 列，无插件）

- 运行策略：`lenses:opencode-go/deepseek-v4.1-flash+critic:antigravity/gemini-3.8-flash`（报告见 `runs/parking-lot/report.md`）。
- 诊断结果：共确认 **15 项** 病灶（High 2 / Medium 13，全部达到实锤档位；耗时 447.48s，LLM 调用 66 次，751,188 input / 42,792 output tokens）。
- 代表性发现：`唯一主键` 重复（48 行）、同 `停车场编号` 下高德坐标跨行大幅漂移与截断值 `12.163955833` / 他场坐标串列（26 行，涉及 8 个物理车场）、`989632` 泊位总数 `240` 与开放泊位数 `100` 及分项之和 `260` 矛盾、`城区编号` `2/02` 与 `路内停车收费类型` `0/00` 零填充漂移、`开放时间` 4 种写法混杂（51 行）与 `laitingche*` 批次 `访客车位数 == 月租车位数` 等。

### 数据集 2：Yamibo 漫画区全量数据（53,762 行 × 26 列，`yamibo` 插件 + 100 条系列分组黄金集）

100 条人工核验黄金集（[gold.jsonl](plugins/yamibo/gold.jsonl)）围绕真实清洗目标（矫正 `series_id` 漏并拆碎与错并混桶，忽略章节号与不影响分桶的单篇噪声）构建，包含 `dirty_under_grouped` 35 条、`dirty_over_grouped` 25 条、`clean_well_grouped_multi` 20 条及 `clean_standalone_oneshot` 20 条。因本轮 Critic 阶段 `antigravity/gemini-3.8-flash` 触发 502 配额耗尽，Critic 组使用 `--critic-model opencode-go/glm-5.3-flash --resume` 跑完 5 组对照（见 `runs/yamibo-bench/bench-report.md`）：

| 策略 | 病灶数 | Precision | Recall | F1 | 干净样本误报率 | Cohen's κ | 耗时 | Token (in/out) |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `non-ai` | 2 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 2.1s | 0 / 0 |
| `single:deepseek` | 3 | 100.0% | 53.3% | 69.6% | 0.0% | 0.478 | 189.7s | 296,037 / 9,770 |
| `single:gemini` | 2 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 1124.8s | 250,805 / 16,326 |
| `single:deepseek+critic:opencode-go/glm-5.3-flash` | 2 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 254.2s | 259,358 / 13,677 |
| `lenses+critic`（Critic: `glm-5.3-flash`） | 8 | 100.0% | 33.3% | 50.0% | 0.0% | 0.286 | 659.1s | 1,237,795 / 70,703 |

- **误报清零与 `single:deepseek` 召回跃升**：引入交卷宽限轮、预检样本去重与防连坐主桶约束后，5 组策略对 40 条干净样本的误报率全部降为 **0.0%**（前序版本 `lenses+critic` 曾为 40.0%）；`single:deepseek` 写出全表 `JOIN/GROUP BY` 模版规则 `yamibo-author-level-merge-independent-oneshots`（85 行），将错并混桶召回从 32% 拉升至 **80%**（总体 Recall 53.3%、F1 **69.6%**）。
- **`lenses+critic` 全表深层覆盖（`runs/yamibo-full/report.md`）**：虽然未覆盖黄金集抽中的中小同人混桶（其 `yamibo-franchise-tag-false-aggregation` 限定了 `dcircle >= 3`）和跨语种日文孤儿，但在全表 53,762 行中额外查实 **6 类 / 373 行**静态规则与单 Agent 均未触及的结构问题，包括：`[布卡转载]`/`[同人誌]` 错位拆桶（186 行）、合集名落入 `author_guess` 拆散单帖（69 行，Critic `NARROW` 剔除 4 条已正确归桶记录）、IP/汉化组兜底假聚合（49 行，Critic `NARROW` 从 `sid=17881` 中摘除 5 条健康连载章节）、`normalized_core_title` 同名换键孤儿（26 行，Critic 揪出 `放學後` 同名异作反例并 `DOWNGRADE`）、删帖占位伪系列（30 行）以及「授权转载」前缀残留拆散《荒垄花开》《言与吻》（13 行）。
