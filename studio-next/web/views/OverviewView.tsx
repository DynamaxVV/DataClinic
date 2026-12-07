import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { HealthGauge } from "@web/components/HealthGauge";
import { VirtualTable } from "@web/components/VirtualTable";
import {
  loadRawRows,
  loadRawRowsPair,
  rawMaskedPage,
  rawRowsPage,
  selectCase,
  setActiveTab,
  studioState,
} from "@web/state/store";

type PreviewMode = "masked" | "raw" | "compare" | "clean";

export function OverviewView() {
  const [previewMode, setPreviewMode] = createSignal<PreviewMode>("masked");
  const [onlyChangedCols, setOnlyChangedCols] = createSignal(false);
  const [tableSearch, setTableSearch] = createSignal("");

  const st = () => studioState();

  createEffect(() => {
    const mode = previewMode();
    if (!st()?.hasSession) return;
    if (mode === "raw") {
      void loadRawRows(0, 200, true);
    } else if (mode === "compare") {
      void loadRawRowsPair(0, 200);
    }
  });

  const activeTable = createMemo(() => {
    const s = st();
    if (!s) {
      return {
        columns: [] as string[],
        rows: [] as Array<Record<string, unknown>>,
        compareRows: undefined as Array<Record<string, unknown>> | undefined,
        sensitive: [] as string[],
      };
    }
    const mode = previewMode();
    if (mode === "compare") {
      const masked = rawMaskedPage();
      const unmasked = rawRowsPage();
      return {
        columns: masked?.columns ?? s.tablePreview?.columns ?? [],
        rows: masked?.rows ?? s.tablePreview?.rawRedactedRows ?? [],
        compareRows: unmasked?.rows ?? [],
        sensitive: masked?.sensitiveColumns ?? s.excludedColumns,
      };
    }
    if (mode === "raw") {
      const page = rawRowsPage();
      return {
        columns: page?.columns ?? s.tablePreview?.columns ?? [],
        rows: page?.rows ?? [],
        compareRows: undefined,
        sensitive: page?.sensitiveColumns ?? s.excludedColumns,
      };
    }
    if (mode === "clean") {
      return {
        columns: s.tablePreview?.cleanColumns ?? [],
        rows: s.tablePreview?.cleanPreviewRows ?? [],
        compareRows: undefined,
        sensitive: [],
      };
    }
    return {
      columns: s.tablePreview?.columns ?? [],
      rows: s.tablePreview?.rawRedactedRows ?? [],
      compareRows: undefined,
      sensitive: s.tablePreview?.excludedColumns ?? s.excludedColumns,
    };
  });

  const privacyLabel = (d: string): string => {
    if (d === "excluded") return "敏感剥离";
    if (d === "free_text_ner") return "自由文本 NER";
    if (d === "allowed_exposed") return "已放行";
    return "安全公开";
  };

  const jumpToCase = (caseId: string) => {
    selectCase(caseId);
    setActiveTab("review");
  };

  return (
    <Show when={st()?.hasSession}>
      <div>
        <HealthGauge health={st()!.healthIndex} conservation={st()!.conservation} />

        <div class="surface-panel" style={{ "margin-bottom": "24px" }}>
          <div class="section-header">
            <div>
              <h2 class="section-title">字段质量与隐私矩阵</h2>
              <p class="section-sub">
                共 {st()!.columnSummaries.length} 列，其中 {st()!.excludedColumns.length} 个敏感列在闸门编译时物理剥离。
              </p>
            </div>
            <Show when={st()!.pendingCount > 0}>
              <button class="btn btn-primary btn-sm" onClick={() => setActiveTab("review")}>
                前往裁决 {st()!.pendingCount} 项待审案卷
              </button>
            </Show>
          </div>

          <div class="matrix-table-wrap">
            <table class="clean-table">
              <thead>
                <tr>
                  <th>字段名</th>
                  <th>推断类型</th>
                  <th>缺失率</th>
                  <th>唯一值数</th>
                  <th>隐私处置</th>
                  <th>关联案卷</th>
                </tr>
              </thead>
              <tbody>
                <For each={st()!.columnSummaries}>
                  {(col) => (
                    <tr>
                      <td class="mono" style={{ "font-weight": 600 }}>
                        {col.name}
                      </td>
                      <td class="mono">{col.inferredType}</td>
                      <td class="mono">{col.missingPct.toFixed(1)}%</td>
                      <td class="mono">{col.distinctCount.toLocaleString()}</td>
                      <td>
                        <span class={`privacy-dot ${col.privacyDisposition}`}>
                          {privacyLabel(col.privacyDisposition)}
                        </span>
                      </td>
                      <td>
                        <Show
                          when={col.directCaseIds.length > 0}
                          fallback={<span class="section-sub">无异常</span>}
                        >
                          <button
                            class="btn btn-sm"
                            onClick={() => jumpToCase(col.directCaseIds[0])}
                          >
                            查看案卷 ({col.directCaseIds.length})
                          </button>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </div>

        <div class="surface-panel">
          <div class="section-header" style={{ "margin-bottom": "10px" }}>
            <div>
              <h2 class="section-title">数据表预览与脱敏核验</h2>
              <p class="section-sub">
                随时切换「脱敏后」「脱敏前（仅本机明文）」或「脱敏前后对比」，直观核验每格脱敏效果。
              </p>
            </div>
            <Show when={previewMode() === "raw" || previewMode() === "compare"}>
              <span class="local-raw-badge">仅本机内存展示 · 零字节出域</span>
            </Show>
          </div>

          <div class="vtable-toolbar">
            <div class="nav-tabs">
              <button
                class={`nav-tab ${previewMode() === "masked" ? "active" : ""}`}
                onClick={() => setPreviewMode("masked")}
              >
                脱敏后（安全视图）
              </button>
              <button
                class={`nav-tab ${previewMode() === "raw" ? "active" : ""}`}
                onClick={() => setPreviewMode("raw")}
              >
                脱敏前（本机明文）
              </button>
              <button
                class={`nav-tab ${previewMode() === "compare" ? "active" : ""}`}
                onClick={() => setPreviewMode("compare")}
              >
                脱敏前后对比
              </button>
              <button
                class={`nav-tab ${previewMode() === "clean" ? "active" : ""}`}
                onClick={() => setPreviewMode("clean")}
              >
                洁净视图（治理后）
              </button>
            </div>

            <div style={{ display: "flex", gap: "8px", "align-items": "center" }}>
              <Show when={previewMode() === "compare"}>
                <label class="toggle-chip">
                  <input
                    type="checkbox"
                    checked={onlyChangedCols()}
                    onChange={(e) => setOnlyChangedCols(e.currentTarget.checked)}
                  />
                  <span>仅看脱敏变化列</span>
                </label>
              </Show>
              <input
                class="text-input"
                style={{ width: "220px", height: "32px" }}
                value={tableSearch()}
                onInput={(e) => setTableSearch(e.currentTarget.value)}
                placeholder="实时过滤行内容..."
              />
            </div>
          </div>

          <VirtualTable
            columns={activeTable().columns}
            rows={activeTable().rows}
            compareRows={activeTable().compareRows}
            sensitiveColumns={activeTable().sensitive}
            search={tableSearch()}
            onlyChangedCols={onlyChangedCols()}
          />
        </div>
      </div>
    </Show>
  );
}
