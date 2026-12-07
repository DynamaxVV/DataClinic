import { For, Show, createMemo, createSignal } from "solid-js";

const ROW_HEIGHT = 38;
const COMPARE_ROW_HEIGHT = 48;
const VIEWPORT_HEIGHT = 400;
const OVERSCAN = 8;

const REDACTED_TOKEN_RE = /^\[REDACTED\]$|^<[^>]+>$|\*\*\*/;

export function VirtualTable(props: {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  compareRows?: Array<Record<string, unknown>>;
  sensitiveColumns?: string[];
  search?: string;
  onlyChangedCols?: boolean;
}) {
  const [scrollTop, setScrollTop] = createSignal(0);

  const isCompare = () => Boolean(props.compareRows && props.compareRows.length > 0);
  const rowHeight = () => (isCompare() ? COMPARE_ROW_HEIGHT : ROW_HEIGHT);
  const sensitiveSet = createMemo(() => new Set(props.sensitiveColumns ?? []));

  const formatCell = (val: unknown): string => {
    if (val === null || val === undefined || val === "") return "NULL";
    if (typeof val === "object") return JSON.stringify(val);
    return String(val);
  };

  const compareByRowId = createMemo(() => {
    const map = new Map<string, Record<string, unknown>>();
    const list = props.compareRows ?? [];
    for (let i = 0; i < list.length; i += 1) {
      const r = list[i];
      const key = r._row_id !== undefined ? String(r._row_id) : `idx:${i}`;
      map.set(key, r);
    }
    return map;
  });

  const changedColumnsSet = createMemo(() => {
    const set = new Set<string>();
    if (!isCompare()) return set;
    const rawMap = compareByRowId();
    const list = props.rows;
    for (let i = 0; i < list.length; i += 1) {
      const maskedRow = list[i];
      const key = maskedRow._row_id !== undefined ? String(maskedRow._row_id) : `idx:${i}`;
      const rawRow = rawMap.get(key);
      if (!rawRow) continue;
      for (const col of props.columns) {
        if (formatCell(rawRow[col]) !== formatCell(maskedRow[col])) {
          set.add(col);
        }
      }
    }
    return set;
  });

  const displayColumns = createMemo(() => {
    if (isCompare() && props.onlyChangedCols) {
      const changed = changedColumnsSet();
      const filtered = props.columns.filter((c) => changed.has(c));
      return filtered.length > 0 ? filtered : props.columns;
    }
    return props.columns;
  });

  const filteredRows = createMemo(() => {
    const q = (props.search ?? "").trim().toLowerCase();
    if (!q) return props.rows;
    const rawMap = compareByRowId();
    return props.rows.filter((row, idx) => {
      const key = row._row_id !== undefined ? String(row._row_id) : `idx:${idx}`;
      const rawRow = rawMap.get(key);
      return displayColumns().some((col) => {
        const val = row[col];
        const rawVal = rawRow?.[col];
        return (
          (val !== null && val !== undefined && String(val).toLowerCase().includes(q)) ||
          (rawVal !== null && rawVal !== undefined && String(rawVal).toLowerCase().includes(q))
        );
      });
    });
  });

  const totalHeight = createMemo(() => filteredRows().length * rowHeight());

  const visibleSlice = createMemo(() => {
    const rh = rowHeight();
    const start = Math.max(0, Math.floor(scrollTop() / rh) - OVERSCAN);
    const visibleCount = Math.ceil(VIEWPORT_HEIGHT / rh) + OVERSCAN * 2;
    const end = Math.min(filteredRows().length, start + visibleCount);
    const items: Array<{ index: number; row: Record<string, unknown> }> = [];
    const list = filteredRows();
    for (let i = start; i < end; i += 1) {
      items.push({ index: i, row: list[i] });
    }
    return items;
  });

  const renderStyledValue = (text: string) => {
    if (text === "NULL") {
      return <span class="cell-null">NULL</span>;
    }
    if (REDACTED_TOKEN_RE.test(text)) {
      return <span class="cell-redacted">{text}</span>;
    }
    return <span>{text}</span>;
  };

  return (
    <div
      class="vtable-scroll"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div class="vtable-header">
        <div class="vtable-cell row-id-col">#</div>
        <For each={displayColumns()}>
          {(col) => (
            <div
              class={`vtable-cell ${isCompare() ? "compare-col" : ""} ${
                sensitiveSet().has(col) || changedColumnsSet().has(col) ? "sensitive-col" : ""
              }`}
              title={sensitiveSet().has(col) ? `${col}（敏感列）` : col}
            >
              {col}
              <Show when={sensitiveSet().has(col) || changedColumnsSet().has(col)}>
                <span class="col-mask-tag">脱敏</span>
              </Show>
            </div>
          )}
        </For>
      </div>

      <div class="vtable-body" style={{ height: `${Math.max(rowHeight(), totalHeight())}px` }}>
        <For each={visibleSlice()}>
          {(item) => {
            const rowKey =
              item.row._row_id !== undefined ? String(item.row._row_id) : `idx:${item.index}`;
            const rawRow = () => compareByRowId().get(rowKey);
            return (
              <div
                class={`vtable-row ${isCompare() ? "compare-row" : ""}`}
                style={{
                  height: `${rowHeight()}px`,
                  transform: `translateY(${item.index * rowHeight()}px)`,
                }}
              >
                <div class="vtable-cell row-id-col">
                  {item.row._row_id !== undefined ? String(item.row._row_id) : item.index + 1}
                </div>
                <For each={displayColumns()}>
                  {(col) => {
                    const maskedText = formatCell(item.row[col]);
                    if (isCompare() && rawRow()) {
                      const rawText = formatCell(rawRow()![col]);
                      const changed = rawText !== maskedText;
                      if (changed) {
                        return (
                          <div
                            class="vtable-cell compare-col compare-changed"
                            title={`脱敏前：${rawText}\n脱敏后：${maskedText}`}
                          >
                            <span class="cmp-raw">{rawText}</span>
                            <span class="cmp-arrow">→</span>
                            <span class="cmp-masked">{maskedText}</span>
                          </div>
                        );
                      }
                      return (
                        <div class="vtable-cell compare-col" title={maskedText}>
                          {renderStyledValue(maskedText)}
                        </div>
                      );
                    }
                    return (
                      <div
                        class={`vtable-cell ${sensitiveSet().has(col) ? "sensitive-col" : ""}`}
                        title={maskedText}
                      >
                        {renderStyledValue(maskedText)}
                      </div>
                    );
                  }}
                </For>
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}
