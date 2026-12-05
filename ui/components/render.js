import { html } from "npm:htl";

/**
 * Splits inline `code` segments so backticks render cleanly as <code> elements.
 */
function renderFormattedProse(text) {
  const str = String(text ?? "");
  const parts = [];
  let cursor = 0;
  const re = /`([^`]+)`/g;
  let match = re.exec(str);
  while (match) {
    if (match.index > cursor) {
      parts.push(str.slice(cursor, match.index));
    }
    parts.push(html`<code>${match[1]}</code>`);
    cursor = match.index + match[0].length;
    match = re.exec(str);
  }
  if (cursor < str.length) {
    parts.push(str.slice(cursor));
  }
  return parts;
}

/**
 * Builds an HTML <table> directly via DOM APIs so dynamic rows/columns are never
 * stripped by HTML5 context-free fragment parsing inside template literals.
 */
export function buildHtmlTable(headers, rows, className = "compact-table") {
  const table = document.createElement("table");
  table.className = className;

  const thead = document.createElement("thead");
  const headTr = document.createElement("tr");
  for (const h of headers) {
    const th = document.createElement("th");
    th.textContent = String(h);
    headTr.appendChild(th);
  }
  thead.appendChild(headTr);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  for (const cells of rows) {
    const tr = document.createElement("tr");
    for (const cell of cells) {
      const td = document.createElement("td");
      const spec =
        cell && typeof cell === "object" && ("text" in cell || "node" in cell)
          ? cell
          : { text: cell };
      if (spec.className) {
        td.className = spec.className;
      }
      if (spec.node) {
        td.appendChild(spec.node);
      } else {
        const val = spec.text;
        td.textContent = val === null || val === undefined || val === "" ? "(空)" : String(val);
      }
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const wrap = document.createElement("div");
  wrap.className = "table-scroll";
  wrap.appendChild(table);
  return wrap;
}

/**
 * Renders a horizontal stat strip separated by 1px borders.
 * Each item supports `{ label, value, sub? }`.
 */
export function renderMetricStrip(items) {
  return html`
    <div class="metric-strip">
      ${items.map(
        (item) => html`
          <div class="metric-cell">
            <span class="metric-label">${item.label}</span>
            <span class="metric-value">${item.value}</span>
            ${item.sub ? html`<span class="metric-sub">${item.sub}</span>` : null}
          </div>
        `,
      )}
    </div>
  `;
}

function renderSplitGroupCard(card, onInspectBucket) {
  const hasTarget = Boolean(card.targetBucket);
  const gridClass = hasTarget ? "split-compare" : "split-compare split-compare--single";

  return html`
    <div class="spotlight-surface">
      <div class="spotlight-head">
        <span class="spotlight-title">${card.title}</span>
      </div>
      <div class="spotlight-sub">${card.subtitle}</div>
      <div class=${gridClass}>
        ${
          card.targetBucket
            ? html`
                <div class="split-col">
                  <div class="split-col-label split-col-label--ok">
                    <span>主系列桶 #${card.targetBucket.groupId}（${card.targetBucket.totalCount} 帖）</span>
                    <button
                      type="button"
                      class="inline-action-link"
                      onclick=${() =>
                        onInspectBucket?.(
                          card.targetBucket.lookupColumn,
                          card.targetBucket.lookupValue,
                        )}
                    >
                      查看整桶
                    </button>
                  </div>
                  <div class="spotlight-sub">
                    作者: ${card.targetBucket.author}
                  </div>
                  <ul class="sample-line-list">
                    ${card.targetBucket.sampleTitles.map(
                      (t) => html`<li class="sample-line-item">${t}</li>`,
                    )}
                  </ul>
                </div>
              `
            : null
        }
        <div class="split-col">
          <div class="split-col-label split-col-label--warn">
            <span>被拆散到桶外的记录</span>
          </div>
          <ul class="sample-line-list">
            ${card.strandedGroups.map((sg) => {
              const first = sg.rows[0];
              if (!first) return null;
              return html`
                <li class="sample-line-item sample-line-item--warn">
                  <div>
                    <strong>#${sg.groupId}</strong>（${sg.count} 帖）· 异常字段:
                    <span class="culprit-text">${first.highlightField} = ${first.highlightValue}</span>
                    ${
                      onInspectBucket
                        ? html`
                            <span> · </span>
                            <button
                              type="button"
                              class="inline-action-link"
                              onclick=${() => onInspectBucket(sg.lookupColumn, sg.lookupValue)}
                            >
                              查看该桶
                            </button>
                          `
                        : null
                    }
                  </div>
                  <div>${first.title}</div>
                </li>
              `;
            })}
          </ul>
        </div>
      </div>
    </div>
  `;
}

function renderMixedBucketCard(card, onInspectBucket) {
  const tableWrap = buildHtmlTable(
    ["tid", "作品键 (series_key)", "作者/社团 (author_guess)", "原帖标题"],
    card.samplePosts.map((p) => [
      { text: p.id },
      { text: p.key, className: "cell-diff" },
      { text: p.author },
      { text: p.title, className: "wrap-cell" },
    ]),
  );

  return html`
    <div class="spotlight-surface">
      <div class="spotlight-head">
        <span class="spotlight-title">${card.title}</span>
        ${
          onInspectBucket
            ? html`
                <button
                  type="button"
                  class="inline-action-link"
                  onclick=${() => onInspectBucket(card.lookupColumn, card.lookupValue)}
                >
                  查看整桶明细
                </button>
              `
            : null
        }
      </div>
      <div class="spotlight-sub">
        混淆原因: <span class="culprit-text">${card.culpritField}: ${card.culpritValue}</span> · 共 ${card.totalCount} 帖，包含 ${card.distinctKeyCount} 个不同作品键
      </div>
      ${tableWrap}
    </div>
  `;
}

function renderEntityConflictCard(card, onInspectBucket) {
  const diffSet = new Set(card.diffColumns);
  const tableWrap = buildHtmlTable(
    card.displayColumns,
    card.rows.map((row) =>
      card.displayColumns.map((col) => ({
        text: row[col],
        className: diffSet.has(col) ? "cell-diff" : "",
      })),
    ),
  );

  return html`
    <div class="spotlight-surface">
      <div class="spotlight-head">
        <span class="spotlight-title">${card.title}</span>
        ${
          onInspectBucket
            ? html`
                <button
                  type="button"
                  class="inline-action-link"
                  onclick=${() => onInspectBucket(card.entityColumn, card.entityValue)}
                >
                  查看同实体记录
                </button>
              `
            : null
        }
      </div>
      <div class="spotlight-sub">
        冲突点: <span class="culprit-text">${card.conflictSummary}</span>
      </div>
      ${tableWrap}
    </div>
  `;
}

function renderValueDistributionCard(card) {
  const maxCount = Math.max(...card.items.map((x) => x.count), 1);
  return html`
    <div class="spotlight-surface">
      <div class="spotlight-head">
        <span class="spotlight-title">${card.title}</span>
        <span class="page-meta-line">命中 ${card.matchedCount.toLocaleString()} / ${card.totalCount.toLocaleString()} 行</span>
      </div>
      <div class="dist-list">
        ${card.items.map((item) => {
          const widthPct = Math.max(4, Math.round((item.count / maxCount) * 100));
          const labelCls = item.isEmptyLike ? "dist-label dist-label--sentinel" : "dist-label";
          const fillCls = item.isEmptyLike ? "dist-fill dist-fill--sentinel" : "dist-fill";
          return html`
            <div class="dist-row">
              <span class=${labelCls} title=${item.value}>${item.value}</span>
              <div class="dist-track">
                <div class=${fillCls} style=${`width: ${widthPct}%`}></div>
              </div>
              <span class="dist-count">${item.count.toLocaleString()} (${item.pctOfMatched}%)</span>
            </div>
          `;
        })}
      </div>
    </div>
  `;
}

export function renderSpotlight(card, options = {}) {
  const { onInspectBucket } = options;
  if (card.type === "split_group") return renderSplitGroupCard(card, onInspectBucket);
  if (card.type === "mixed_bucket") return renderMixedBucketCard(card, onInspectBucket);
  if (card.type === "entity_conflict") return renderEntityConflictCard(card, onInspectBucket);
  if (card.type === "value_distribution") return renderValueDistributionCard(card);
  return null;
}

export function renderFindingSection(finding, options = {}) {
  const { onInspectBucket, onInspectFinding } = options;
  const pct = (finding.affectedRatio * 100).toFixed(2);
  const sevCls = `sev-marker sev-${finding.severity}`;

  const copySql = async (btn) => {
    if (!finding.selectorSql) return;
    try {
      await navigator.clipboard.writeText(finding.selectorSql);
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1500);
    } catch {
      btn.textContent = "请手动全选复制";
    }
  };

  return html`
    <article class="finding-block">
      <div class="finding-head">
        <div class="finding-title-group">
          <span class=${sevCls}>${finding.severityLabel}</span>
          <h3>${finding.title}</h3>
        </div>
        ${
          onInspectFinding
            ? html`
                <button
                  type="button"
                  class="inline-action-link"
                  onclick=${() => onInspectFinding(finding.id)}
                >
                  查看命中明细 (${finding.affectedCount.toLocaleString()} 行)
                </button>
              `
            : null
        }
      </div>

      <div class="finding-meta-row">
        <span>命中 <strong>${finding.affectedCount.toLocaleString()}</strong> 行 (${pct}%)</span>
        <span>涉及字段: ${finding.columns.join("、") || "整表"}</span>
        <span>${finding.kindLabel}</span>
        <span>证据: ${finding.tierLabel}${finding.criticActionLabel ? ` · ${finding.criticActionLabel}` : ""}</span>
      </div>

      <p class="finding-prose">${renderFormattedProse(finding.summaryCause)}</p>

      ${
        finding.mergedAngles.length > 0
          ? html`
              <details class="tech-drawer">
                <summary>关联发现 (${finding.mergedAngles.length} 项同组问题已合并展示)</summary>
                <div class="tech-drawer-body">
                  ${finding.mergedAngles.map(
                    (ang) => html`
                      <div>
                        <strong>${ang.title}</strong>: ${renderFormattedProse(ang.detail)}
                      </div>
                    `,
                  )}
                </div>
              </details>
            `
          : null
      }

      ${
        finding.spotlights.length > 0
          ? html`
              <div class="spotlight-stack">
                ${finding.spotlights.map((card) => renderSpotlight(card, { onInspectBucket }))}
              </div>
            `
          : null
      }

      <div class="finding-suggestion">
        <strong>修复建议:</strong> ${renderFormattedProse(finding.suggestion)}
      </div>

      <details class="tech-drawer">
        <summary>定位 SQL 与复核记录</summary>
        <div class="tech-drawer-body">
          <div>
            规则标识: <code>${finding.id}</code> · 检出来源: ${finding.sourceRoles.join("、") || "无"}
          </div>
          ${
            finding.externalRef
              ? html`<div>外部参考 (${finding.externalRef.source}): ${finding.externalRef.detail}</div>`
              : null
          }
          ${
            finding.criticNote
              ? html`<div>复核说明: ${finding.criticNote}</div>`
              : null
          }
          ${
            finding.selectorSql
              ? html`
                  <div>
                    <button
                      type="button"
                      class="inline-action-link"
                      onclick=${(ev) => copySql(ev.currentTarget)}
                    >
                      复制定位 SQL
                    </button>
                  </div>
                  <pre class="sql-pre">${finding.selectorSql}</pre>
                `
              : null
          }
        </div>
      </details>
    </article>
  `;
}

/**
 * Generates a UTF-8 BOM CSV Blob URL so Chinese fields open cleanly in Excel/Numbers.
 */
export function buildCsvBlobUrl(rows, columns) {
  const escape = (val) => {
    const str = val === null || val === undefined ? "" : String(val);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replaceAll('"', '""')}"`;
    }
    return str;
  };
  const header = columns.map(escape).join(",");
  const lines = rows.map((r) => columns.map((c) => escape(r[c])).join(","));
  const csv = "\uFEFF" + [header, ...lines].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  return URL.createObjectURL(blob);
}
