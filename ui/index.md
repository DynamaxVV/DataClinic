```js
import { renderMetricStrip } from "./components/render.js";
const overview = FileAttachment("./data/overview.json").json();
```

```js
const totalTables = overview.primaryRuns.length;
const totalRows = overview.primaryRuns.reduce((s, r) => s + r.rowCount, 0);
const totalFindings = overview.primaryRuns.reduce((s, r) => s + r.findingCount, 0);
const highFindings = overview.primaryRuns.reduce((s, r) => s + r.highCount, 0);

display(html`
  <div class="page-title-row">
    <h1>数据体检总览</h1>
    <span class="page-meta-line">全只读快照 · 未改动任何原始数据文件</span>
  </div>
`);

display(
  renderMetricStrip([
    { label: "已体检报告", value: `${totalTables} 份`, sub: `策略评测 ${overview.benches.length} 组` },
    { label: "累计核查行数", value: `${totalRows.toLocaleString()} 行` },
    { label: "检出问题项", value: `${totalFindings} 项`, sub: `其中严重 ${highFindings} 项` },
  ]),
);
```

## 单表体检报告 <a class="help-dot" href="/guide#severity" aria-label="查看体检规则说明">?</a>

```js
if (overview.primaryRuns.length === 0) {
  display(html`<div class="empty-state">暂无运行结果。先执行 diagnose 或 bench 生成报告。</div>`);
} else {
  display(html`
    <div class="run-grid">
      ${overview.primaryRuns.map((run) => {
        const pct = (run.affectedRowUnionRatio * 100).toFixed(1);
        return html`
          <section class="run-surface">
            <div class="run-surface-head">
              <a class="run-surface-title" href=${`/runs/${encodeURIComponent(run.slug)}`}>${run.title}</a>
              <span class="page-meta-line">${run.rowCount.toLocaleString()} 行 × ${run.columnCount} 列</span>
            </div>
            <div class="run-surface-stats">
              <span><strong>${run.findingCount}</strong> 类问题 (严重 ${run.highCount} / 中等 ${run.mediumCount})</span>
              <span>影响 <strong>${run.affectedRowUnionCount.toLocaleString()}</strong> 行 (${pct}%)</span>
              <span>耗时 ${run.wallTimeSec}s · ${run.strategyLabel}</span>
            </div>
            <a class="run-surface-link" href=${`/runs/${encodeURIComponent(run.slug)}`}>打开交互体检报告 →</a>
          </section>
        `;
      })}
    </div>
  `);
}
```

```js
if (overview.primaryRuns.length > 0) {
  display(
    resize((width) => {
      const compact = width < 540;
      const maxChars = compact ? 11 : 18;
      const chartData = overview.primaryRuns.map((r) => {
        const displayTitle =
          compact && r.slug.includes("nonai")
            ? "停车场(纯规则)"
            : compact && r.title.startsWith("拱墅区城管局停车场")
              ? "停车场(三视角)"
              : r.title;
        const short =
          displayTitle.length > maxChars
            ? displayTitle.slice(0, maxChars - 1) + "…"
            : displayTitle;
        return {
          slug: r.slug,
          short,
          fullTitle: r.title,
          high: r.highCount,
          other: r.mediumCount + r.lowCount,
        };
      });
      const labelBySlug = new Map(chartData.map((d) => [d.slug, d.short]));
      const bars = chartData.flatMap((d) => [
        { slug: d.slug, fullTitle: d.fullTitle, kind: "严重问题", count: d.high },
        { slug: d.slug, fullTitle: d.fullTitle, kind: "中等/轻微", count: d.other },
      ]);
      return html`<div class="chart-wrap">
        ${Plot.plot({
          width: Math.max(300, width),
          height: Math.max(150, chartData.length * 46 + 50),
          marginLeft: compact ? 145 : 245,
          marginRight: 40,
          x: { label: "检出问题项数量", grid: true },
          y: {
            label: null,
            domain: chartData.map((d) => d.slug),
            tickFormat: (slug) => labelBySlug.get(slug) ?? slug,
          },
          color: {
            domain: ["严重问题", "中等/轻微"],
            range: ["#b91c1c", "#d97706"],
            legend: true,
          },
          marks: [
            Plot.barX(bars, {
              x: "count",
              y: "slug",
              fill: "kind",
              title: (d) => `${d.fullTitle} · ${d.kind}: ${d.count} 项`,
              tip: true,
            }),
            Plot.ruleX([0]),
          ],
        })}
      </div>`;
    }),
  );
}
```

## 策略横向评测 <a class="help-dot" href="/guide#bench" aria-label="查看评测口径">?</a>

```js
if (overview.benches.length === 0) {
  display(html`<div class="empty-state">暂无策略对比数据。</div>`);
} else {
  display(html`
    <div class="run-grid">
      ${overview.benches.map(
        (b) => html`
          <section class="run-surface run-surface--bench">
            <div class="run-surface-head">
              <a class="run-surface-title" href=${`/bench/${encodeURIComponent(b.slug)}`}>${b.title}</a>
              <span class="page-meta-line">${b.goldCount} 道人工核验样本</span>
            </div>
            <div class="run-surface-stats">
              <span>对比 <strong>${b.strategyCount}</strong> 种跑法</span>
              <span>错分组样本 ${b.dirtyTotal} 条 · 正常对照 ${b.cleanTotal} 条</span>
            </div>
            <a class="run-surface-link" href=${`/bench/${encodeURIComponent(b.slug)}`}>查看逐题对比与抓出率 →</a>
          </section>
        `,
      )}
    </div>
  `);
}
```
