# Demo 1: AI 直喂翻车 vs 可信 MCP 闸门 & 本地 ONNX NER 实测结果

- 复现命令：`source /Volumes/E/cache-env.sh && npx tsx demos/ai-failure-vs-mcp/run.ts`
- 实测时间：`2026-12-05T08:00:58.471Z`
- 国产合规模型网关：Magpie 本地网关（`http://127.0.0.1:3425/v1`）

## Part A：单列混指标自动识别与语义拦截（第三产业行业分布信息）

- 数据集：`数据集-企业-第三产业行业分布信息-省市监局.csv`（10,599 行）
- 零手动规则自动生成 `clinic.semantic.yaml`：**是**，自动受护列共 **8** 列（`批发和零售业`, `交通运输、仓储和邮政业`, `住宿和餐饮业`, `信息传输、软件和信息技术服务业`, `金融业`, `房地产业`, `租赁和商务服务业`, `行业累计`）

### 1. 同口径 16 行原始片段对照（确定性真值 vs 直喂模型）

- 同一 16 行原始 CSV 片段（含 `07 / 同比增幅 / 10 / 06 / 11 / 04 / 09 / 02 / 05 / 01`）：
  - 确定性真值：非比率行 **12** 行，精确加总 = **751,716**；比率行（同比增幅 %）**4** 行（不可直接求和）。
  - 原始直喂模型（`group/auto-deepseek-v4-1-flash`，耗时 **3017 ms**）输出摘录：
    > 有效“行业累计”数值总计为 **863,818**。
    > 
    > 说明：仅统计该列中为绝对数值的行（剔除同比增幅百分比行及空值），将 918、123028、83133、134841、87056、19950、8349、91046、71586、28905、89168、13736 相加所得。

### 2. 全表（10,599 行）DataClinic 只读 MCP 闸门表现

1. **未分组混指标求和被 AST + 语义层硬拦截**：
   - SQL：`SELECT SUM(TRY_CAST("行业累计" AS DOUBLE)) AS total_industry FROM clean_verified_view`
   - 结果：`QUERY_REJECTED` [semantic] — metric_mix_guard: filter or GROUP BY the required dimension
2. **绝对量纲行（`WHERE "统计类型" <> '同比增幅'`）按统计类型分组求和**：
   - SQL：`SELECT "统计类型", COUNT(*) AS row_count, ROUND(SUM(TRY_CAST("行业累计" AS DOUBLE)), 2) AS sum_count FROM clean_verified_view WHERE "统计类型" <> '同比增幅' GROUP BY "统计类型" ORDER BY row_count DESC LIMIT 5`
   - 耗时：**7 ms**｜估算节省 Token：**349,141**（原始全表估算 349,680 tokens）

| 统计类型（绝对量纲） | 行数 | 行业累计精确汇总 |
| :--- | ---: | ---: |
| 02 | 560 | 27,490,812 |
| 03 | 560 | 28,104,414 |
| 01 | 549 | 27,483,454 |
| 06 | 422 | 20,753,296 |
| 04 | 422 | 20,576,355 |

3. **同比增幅行（`WHERE "统计类型" = '同比增幅'`）仅做分布统计（COUNT / AVG / MIN / MAX，严禁 SUM 百分比）**：
   - SQL：`SELECT "统计类型", COUNT(*) AS row_count, ROUND(AVG(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS avg_yoy_pct, ROUND(MIN(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS min_yoy_pct, ROUND(MAX(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS max_yoy_pct FROM clean_verified_view WHERE "统计类型" = '同比增幅' GROUP BY "统计类型"`
   - 结果：行数 **5286**｜均值 **6.49%**｜区间 **[-100%, 426.57%]**（耗时 **6 ms**）

### 3. 双层结论解读（回应“给模型配 SQL / Python 不就行了？”）

- **第一层（直喂原文的成本与算术天花板）**：全表直传约消耗 **349,680 tokens**；即便只喂 16 行原始片段，模型虽正确识别并剔除了 4 行同比增幅，仍在 12 个整数连加时心算出错（输出 **863,818** vs 真值 **751,716**）。
- **第二层（配了 SQL / Python 依然会静默算错口径）**：本表同一列（如 `行业累计`）同时混入了 **5286** 行同比百分比与多期累计户数（`01`/`02`/`03` 各期累计均约 2,700–2,800 万）。若直接给模型开放裸 SQLite/Python 而不加语义闸门，`SUM("行业累计")` 不会报任何语法错——SQLite 会把 `'12.5%'` 静默强转成小数混入户数求和；就算用 `TRY_CAST` / `pd.to_numeric` 把百分比转为 `NULL`，未按 `统计类型` 拆维仍会把多期累计重复叠加、静默放大十几倍。
- **DataClinic 的不可替代性**：无需手写规则，自动生成 `clinic.semantic.yaml` 护住全部 **8** 个混指标列，在 DuckDB AST 语义层直接红盾拦截 `QUERY_REJECTED [semantic]`，倒逼下游 Agent 必须按 `统计类型` 过滤或分组后查询（**7 ms** 出精确结果、节省 **349,141** tokens）。

## Part B：受限单 Agent 语义发现（上市企业科技投入信息）

- 数据集：`数据集-科创跨表-上市企业科技投入信息.csv`（6067 行）
- **确定性 SQL 独立核验真值**：`有效发明专利数=0 且 占比>0` = **4500** 行；`占比>100` = **18** 行（最大 **217348%**）；`专利数>0` 行中与派生比例一致 **659** 行、不符 **4755** 行。
- 离线确定性探针（`--mode offline --strategy non-ai`）：发现 **1** 项结构病灶（全空列），未覆盖跨列算术矛盾。
- 脱敏单 Agent 诊断（`--mode redacted --strategy single --model auto/deepseek-v4.1-flash`）：共发现 **6** 项（其中 Agent 语义发现 **5** 项；表中受影响行数均为本地 SQL 选择器确定性回算结果，模型自由文本说明单独归类为 `modelNarrative` 存于 `comparison.json`，不作为未核验事实指标）。
- 出域审计 `outbound_payload.json`：存在=true，SHA-256=`bc8b830fd6f644ba1c5870ba85752cdbd3dbecf37b041b5fc6dec5484ec829ce`，原始手机号/身份证泄露=**0 / 0**。

| 病灶 ID | 模型推断标题（假设，以 SQL 回算为准） | 涉及列 | SQL 选择器回算命中行数 |
| :--- | :--- | :--- | ---: |
| `ratio-out-of-range` | 有效发明专利占比存在超出百分比值域的异常值 | 专利数, 有效发明专利数, 有效发明专利占比 | 18 |
| `zero-patent-nonzero-ratio` | 专利数为零但有效发明专利占比仍为正数 | 专利数, 有效发明专利数, 有效发明专利占比 | 204 |
| `zero-numerator-nonzero-ratio` | 有效发明专利数为零但占比为正值 | 专利数, 有效发明专利数, 有效发明专利占比 | 4279 |
| `ratio-count-arithmetic-mismatch` | 有效发明专利数与专利数计算出的占比同占比列不一致 | 专利数, 有效发明专利数, 有效发明专利占比 | 459 |
| `numeric-columns-stored-as-text` | 数值型指标列实际以 TEXT 存储 | 专利数, 有效发明专利数, 有效发明专利占比, 研发人数, 研发经费 | 6067 |

## Part C：AstrLink Guard 本地 CPU ONNX NER + 阴性对照

真实数据表仅记录聚合计数与延迟指标，不输出任何真实单元格文本或无盐哈希：

| 数据集 | 角色 | 扫描行数 | 扫描单元格 | 实体命中分布（聚合计数） | 平均耗时 (ms/cell) |
| :--- | :--- | ---: | ---: | :--- | ---: |
| `数据集-跨表宽表-衢州市招投标招标公告信息-01.csv` | 自由文本 PII 阳性样本 | 30 | 210 | `{"ADDRESS":121,"NAME":56}` | 0.2 |
| `数据集-科创跨表-临平区知识产权专利公共开放信息-01.csv` | 专利公开信息阴性对照 | 50 | 250 | 误报 **0** | 0.17 |

- 合成例句占位符脱敏效果（100% 合成句，不含真实数据）：`详情请咨询：客服[PHONE]、[NAME]，地址：[ADDRESS]`
