```js
import { renderMetricStrip, buildHtmlTable } from "../components/render.js";

const bench = FileAttachment(`../data/bench-${observable.params.bench}.json`).json();
```

```js
const bestRecall = [...bench.strategies].sort(
  (a, b) => b.dirtyCaptureRate - a.dirtyCaptureRate || a.wallTimeSec - b.wallTimeSec,
)[0];
const maxCoverage = [...bench.strategies].sort(
  (a, b) => b.fullTableUnionRows - a.fullTableUnionRows,
)[0];
const zeroFprAll = bench.strategies.every((s) => s.cleanFlagged === 0);

display(html`
  <div class="page-title-row">
    <h1>${bench.summary.title}</h1>
    <span class="page-meta-line">${bench.summary.goldCount} 道人工核验样本 · 目标: 系列归组准确性</span>
  </div>
`);

display(
  renderMetricStrip([
    {
      label: "正常对照误伤率",
      value: zeroFprAll ? "0.0%" : `${(Math.max(...bench.strategies.map((s) => s.cleanFpr)) * 100).toFixed(1)}%`,
      sub: `${bench.summary.cleanTotal} 道正常帖全组${zeroFprAll ? "零误报" : "情况"}`,
    },
    {
      label: "考卷最高抓出率",
      value: bestRecall ? `${bestRecall.dirtyFound}/${bestRecall.dirtyTotal} (${(bestRecall.dirtyCaptureRate * 100).toFixed(1)}%)` : "0",
      sub: bestRecall?.strategyLabel,
    },
    {
      label: "全表最多查出",
      value: maxCoverage ? `${maxCoverage.fullTableUnionRows.toLocaleString()} 行` : "0 行",
      sub: maxCoverage ? `${maxCoverage.strategyLabel} · ${maxCoverage.findingsCount} 类问题` : "",
    },
  ]),
);
```

## 60 道错分组题抓出率与分题型表现 <a class="help-dot" href="/guide#bench" aria-label="查看评测标准说明">?</a>

```js
display(
  resize((width) => {
    const compact = width < 640;
    const rows = bench.strategies.flatMap((s) => [
      {
        strategy: s.strategyLabel,
        bucket: "总错题 (60题)",
        rate: Number((s.dirtyCaptureRate * 100).toFixed(1)),
        hitText: `${s.dirtyFound}/${s.dirtyTotal} (${(s.dirtyCaptureRate * 100).toFixed(0)}%)`,
      },
      {
        strategy: s.strategyLabel,
        bucket: "漏并拆碎 (35题)",
        rate: Number((s.underGroupedRate * 100).toFixed(1)),
        hitText: `${s.underGroupedHit}/${s.underGroupedTotal} (${(s.underGroupedRate * 100).toFixed(0)}%)`,
      },
      {
        strategy: s.strategyLabel,
        bucket: "错并混桶 (25题)",
        rate: Number((s.overGroupedRate * 100).toFixed(1)),
        hitText: `${s.overGroupedHit}/${s.overGroupedTotal} (${(s.overGroupedRate * 100).toFixed(0)}%)`,
      },
    ]);

    if (compact) {
      const totalOnly = rows.filter((r) => r.bucket === "总错题 (60题)");
      return html`<div class="chart-wrap">
        ${Plot.plot({
          width: Math.max(300, width),
          height: 210,
          marginLeft: 145,
          marginRight: 70,
          y: { label: null },
          x: { label: "总错题抓出率 (%)", domain: [0, 100], grid: true },
          marks: [
            Plot.barX(totalOnly, { x: "rate", y: "strategy", fill: "#1d4ed8", tip: true }),
            Plot.text(totalOnly, {
              x: "rate",
              y: "strategy",
              text: "hitText",
              dx: 6,
              textAnchor: "start",
              fill: "#374151",
            }),
            Plot.ruleX([0]),
          ],
        })}
      </div>`;
    }

    return html`<div class="chart-wrap">
      ${Plot.plot({
        width: Math.max(540, width),
        height: 260,
        marginLeft: 210,
        marginRight: 24,
        fx: { label: null, domain: ["总错题 (60题)", "漏并拆碎 (35题)", "错并混桶 (25题)"] },
        y: { label: null },
        x: { label: "抓出率 (%)", domain: [0, 118], grid: true },
        color: {
          domain: ["总错题 (60题)", "漏并拆碎 (35题)", "错并混桶 (25题)"],
          range: ["#1d4ed8", "#0f766e", "#b45309"],
        },
        marks: [
          Plot.barX(rows, {
            x: "rate",
            y: "strategy",
            fx: "bucket",
            fill: "bucket",
            tip: true,
          }),
          Plot.text(rows, {
            x: "rate",
            y: "strategy",
            fx: "bucket",
            text: "hitText",
            dx: 4,
            textAnchor: "start",
            fill: "#374151",
          }),
          Plot.ruleX([0]),
        ],
      })}
    </div>`;
  }),
);
```

## 各策略全表覆盖度与代价对比

```js
display(
  buildHtmlTable(
    [
      "策略跑法",
      "问题类数",
      "全表影响行数",
      "错题抓出 (60题)",
      "漏并拆碎 (35题)",
      "错并混桶 (25题)",
      "正常题误伤 (40题)",
      "耗时",
      "完整明细",
    ],
    bench.strategies.map((st) => {
      const strong = document.createElement("strong");
      strong.textContent = st.strategyLabel;

      const linkWrap = document.createElement("span");
      if (st.reportSlug) {
        const a = document.createElement("a");
        a.href = `/runs/${encodeURIComponent(st.reportSlug)}`;
        a.textContent = "查看报告 →";
        linkWrap.appendChild(a);
      } else {
        linkWrap.textContent = "无";
      }

      return [
        { node: strong },
        { text: st.findingsCount },
        { text: st.fullTableUnionRows.toLocaleString() },
        { text: `${st.dirtyFound}/${st.dirtyTotal} (${(st.dirtyCaptureRate * 100).toFixed(1)}%)` },
        { text: `${st.underGroupedHit}/${st.underGroupedTotal} (${(st.underGroupedRate * 100).toFixed(0)}%)` },
        { text: `${st.overGroupedHit}/${st.overGroupedTotal} (${(st.overGroupedRate * 100).toFixed(0)}%)` },
        { text: `${st.cleanFlagged}/${st.cleanTotal} (${(st.cleanFpr * 100).toFixed(1)}%)` },
        { text: `${st.wallTimeSec}s` },
        { node: linkWrap },
      ];
    }),
  ),
);
```

## 100 道人工核验样本逐题清单

```js
const goldFilterInput = Inputs.radio(
  ["全部 100 题", "已抓出问题题", "全部漏抓难点题", "正常对照题 (零误伤)"],
  { label: "样本筛选", value: "全部 100 题" },
);
const goldSearchInput = Inputs.text({ label: "搜索标题或说明", placeholder: "输入作品名、系列号或说明" });

display(html`
  <div class="filter-bar">
    ${goldFilterInput}
    ${goldSearchInput}
  </div>
`);

const goldFilter = Generators.input(goldFilterInput);
const goldSearch = Generators.input(goldSearchInput);
```

```js
const q = goldSearch.trim().toLowerCase();
const rows = bench.goldRows.filter((r) => {
  if (goldFilter === "已抓出问题题" && !(r.label === "dirty" && r.hitCount > 0)) return false;
  if (goldFilter === "全部漏抓难点题" && !(r.label === "dirty" && r.hitCount === 0)) return false;
  if (goldFilter === "正常对照题 (零误伤)" && r.label !== "clean") return false;
  if (q) {
    const hay = `${r.id} ${r.title} ${r.note} ${r.seriesId} ${r.authorGuess}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
});

const tableRows = rows.map((r) => {
  const out = {
    tid: r.id,
    标注类型: r.categoryLabel,
    当前series_id: r.seriesId,
    原帖标题: r.title,
    核验说明: r.note,
  };
  for (const st of bench.strategies) {
    out[st.strategyLabel] = r.hits[st.strategyId] ? "✓" : "·";
  }
  return out;
});

display(html`<div class="table-toolbar"><span>匹配 <strong>${tableRows.length}</strong> 条样本</span></div>`);

if (tableRows.length === 0) {
  display(html`<div class="empty-state">没有匹配的评测样本。</div>`);
} else {
  display(html`
    <div class="table-scroll">
      ${Inputs.table(tableRows, {
        rows: 18,
        layout: "auto",
        select: false,
      })}
    </div>
  `);
}
```
