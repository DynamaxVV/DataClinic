# Demo 1: AI 直喂翻车 vs 可信 MCP 闸门 & 本地 ONNX NER 实测结果

- 复现命令：`source /Volumes/E/cache-env.sh && npx tsx demos/ai-failure-vs-mcp/run.ts`
- 实测时间：`2026-12-05T07:49:24.485Z`
- 国产合规模型网关：Magpie 本地网关（`http://127.0.0.1:3425/v1`）

## Part A：单列混指标自动识别与语义拦截（第三产业行业分布信息）

- 数据集：`数据集-企业-第三产业行业分布信息-省市监局.csv`（10,599 行）
- 零手动规则自动生成 `clinic.semantic.yaml`：**是**，自动受护列共 **8** 列（`批发和零售业`, `交通运输、仓储和邮政业`, `住宿和餐饮业`, `信息传输、软件和信息技术服务业`, `金融业`, `房地产业`, `租赁和商务服务业`, `行业累计`）

### 1. 同口径 16 行原始片段对照（确定性真值 vs 直喂模型）

- 同一 16 行原始 CSV 片段（含 `07 / 同比增幅 / 10 / 06 / 11 / 04 / 09 / 02 / 05 / 01`）：
  - 确定性真值：非比率行 **12** 行，精确加总 = **751,716**；比率行（同比增幅 %）**4** 行（不可直接求和）。
  - 原始直喂模型（`group/auto-deepseek-v4-1-flash`，耗时 **2556 ms**）输出摘录：
    > 有效数值行（统计类型为月份、非百分比）的行业累计合计为 **847,976**。
    > 
    > 计算说明：仅累加行业累计列中的绝对数值（918、123028、83133、134841、87056、19950、8349、91046、71586、28905、89168、13736），同比增幅为百分比行不计入。

### 2. 全表（10,599 行）DataClinic 只读 MCP 闸门表现

1. **未分组混指标求和被 AST + 语义层硬拦截**：
   - SQL：`SELECT SUM(TRY_CAST("行业累计" AS DOUBLE)) AS total_industry FROM clean_verified_view`
   - 结果：`QUERY_REJECTED` [semantic] — metric_mix_guard: filter or GROUP BY the required dimension
2. **绝对量纲行（`WHERE "统计类型" <> '同比增幅'`）按统计类型分组求和**：
   - SQL：`SELECT "统计类型", COUNT(*) AS row_count, ROUND(SUM(TRY_CAST("行业累计" AS DOUBLE)), 2) AS sum_count FROM clean_verified_view WHERE "统计类型" <> '同比增幅' GROUP BY "统计类型" ORDER BY row_count DESC LIMIT 5`
   - 耗时：**5 ms**｜估算节省 Token：**349,141**（原始全表估算 349,680 tokens）

| 统计类型（绝对量纲） | 行数 | 行业累计精确汇总 |
| :--- | ---: | ---: |
| 02 | 560 | 27,490,812 |
| 03 | 560 | 28,104,414 |
| 01 | 549 | 27,483,454 |
| 04 | 422 | 20,576,355 |
| 06 | 422 | 20,753,296 |

3. **同比增幅行（`WHERE "统计类型" = '同比增幅'`）仅做分布统计（COUNT / AVG / MIN / MAX，严禁 SUM 百分比）**：
   - SQL：`SELECT "统计类型", COUNT(*) AS row_count, ROUND(AVG(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS avg_yoy_pct, ROUND(MIN(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS min_yoy_pct, ROUND(MAX(TRY_CAST(REPLACE("行业累计", '%', '') AS DOUBLE)), 2) AS max_yoy_pct FROM clean_verified_view WHERE "统计类型" = '同比增幅' GROUP BY "统计类型"`
   - 结果：行数 **5286**｜均值 **6.49%**｜区间 **[-100%, 426.57%]**（耗时 **5 ms**）

## Part B：受限单 Agent 语义发现（上市企业科技投入信息）

- 数据集：`数据集-科创跨表-上市企业科技投入信息.csv`（6067 行）
- **确定性 SQL 独立核验真值**：`有效发明专利数=0 且 占比>0` = **4500** 行；`占比>100` = **18** 行（最大 **217348%**）；`专利数>0` 行中与派生比例一致 **659** 行、不符 **4755** 行。
- 离线确定性探针（`--mode offline --strategy non-ai`）：发现 **1** 项结构病灶（全空列），未覆盖跨列算术矛盾。
- 脱敏单 Agent 诊断（`--mode redacted --strategy single --model auto/deepseek-v4.1-flash`）：共发现 **7** 项（其中 Agent 语义发现 **6** 项；表中受影响行数均为本地 SQL 选择器确定性回算结果，模型自由文本说明单独归类为 `modelNarrative` 存于 `comparison.json`，不作为未核验事实指标）。
- 出域审计 `outbound_payload.json`：存在=true，SHA-256=`a9e8140e3da7d9ed6fff3c877432b003e68b8e45992ff79220d0c0e0c3beb4bd`，原始手机号/身份证泄露=**0 / 0**。

| 病灶 ID | 标题 | 涉及列 | SQL 选择器回算命中行数 |
| :--- | :--- | :--- | ---: |
| `eff-patent-count-zeroed-vs-pct` | 有效发明专利数为 0 但占比非 0：分子列被占位零覆盖 | 专利数, 有效发明专利数, 有效发明专利占比 | 4500 |
| `eff-patent-positive-with-zero-pct` | 有效发明专利数大于 0 但占比为 0 的互斥矛盾记录 | 专利数, 有效发明专利数, 有效发明专利占比 | 295 |
| `pct-exceeds-100-domain` | 有效发明专利占比超出 0–100 百分比值域（含 217348 等绝对值） | 专利数, 有效发明专利数, 有效发明专利占比 | 18 |
| `pct-nonzero-with-zero-patent-denominator` | 专利数为 0 却给出非零有效发明专利占比（分母为零仍计比例） | 专利数, 有效发明专利占比 | 207 |
| `pct-not-equal-eff-over-total` | 三列均有值时占比仍与 有效/总专利 的比例背离（量级/口径不一致） | 专利数, 有效发明专利数, 有效发明专利占比 | 166 |
| `numeric-columns-stored-as-text` | 数值类指标列以 TEXT 存储，MIN/MAX/比较与排序按字典序执行 | 专利数, 有效发明专利数, 有效发明专利占比, 研发人数, 研发经费 | 6067 |

## Part C：AstrLink Guard 本地 CPU ONNX NER + 阴性对照

真实数据表仅记录聚合计数与延迟指标，不输出任何真实单元格文本或无盐哈希：

| 数据集 | 角色 | 扫描行数 | 扫描单元格 | 实体命中分布（聚合计数） | 平均耗时 (ms/cell) |
| :--- | :--- | ---: | ---: | :--- | ---: |
| `数据集-跨表宽表-衢州市招投标招标公告信息-01.csv` | 自由文本 PII 阳性样本 | 30 | 210 | `{"ADDRESS":121,"NAME":56}` | 0.22 |
| `数据集-科创跨表-临平区知识产权专利公共开放信息-01.csv` | 专利公开信息阴性对照 | 50 | 250 | 误报 **0** | 0.26 |

- 合成例句占位符脱敏效果（100% 合成句，不含真实数据）：`详情请咨询：客服[PHONE]、[NAME]，地址：[ADDRESS]`
