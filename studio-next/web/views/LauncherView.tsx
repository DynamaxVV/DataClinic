import { For, Show, createSignal } from "solid-js";
import {
  busyAction,
  clearStagedTables,
  deleteRun,
  demoDatasets,
  openExistingRun,
  removeStagedTable,
  runs,
  stageLocalPath,
  stageUploadedFiles,
  stagedTables,
  submitStagedTables,
  updateStagedTableSheet,
} from "@web/state/store";

export function LauncherView() {
  const [localPath, setLocalPath] = createSignal("");
  const [dragOver, setDragOver] = createSignal(false);
  let dragDepth = 0;
  let fileInputRef: HTMLInputElement | undefined;

  const isBusy = () => busyAction() !== null;

  const handleDragEnter = (e: DragEvent) => {
    e.preventDefault();
    dragDepth += 1;
    setDragOver(true);
  };

  const handleDragOver = (e: DragEvent) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    if (!dragOver()) setDragOver(true);
  };

  const handleDragLeave = (e: DragEvent) => {
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setDragOver(false);
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    dragDepth = 0;
    setDragOver(false);
  };

  const handlePathSubmit = async (e: Event) => {
    e.preventDefault();
    const p = localPath().trim();
    if (!p) return;
    const ok = await stageLocalPath(p);
    if (ok) setLocalPath("");
  };

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div class="launcher-grid">
      <div class="surface-panel">
        <div class="section-header">
          <div>
            <h1 class="section-title" style={{ "font-size": "19px" }}>
              添加本地数据表并统一开始体检
            </h1>
            <p class="section-sub">
              支持单表或多表（最多 11 张）批量加入队列后统一提交，自动识别表间关联关系；原始文件零修改。
            </p>
          </div>
        </div>

        <div
          class={`dropzone ${dragOver() ? "dragover" : ""}`}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <p class="dropzone-title">拖拽一张或多张数据表到此处，或从本机批量选择</p>
          <p class="dropzone-hint">支持 CSV、XLSX、TSV、Parquet、JSONL；拖入后先加入下方队列，再统一提交体检</p>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".csv,.tsv,.xlsx,.xls,.parquet,.jsonl,.json"
            style={{ display: "none" }}
            onChange={(e) => {
              const files = e.currentTarget.files;
              if (files && files.length > 0) void stageUploadedFiles(files);
              e.currentTarget.value = "";
            }}
          />
          <button
            class="btn btn-primary"
            disabled={isBusy()}
            onClick={() => fileInputRef?.click()}
          >
            {busyAction() === "stage-upload" ? "正在识别文件..." : "选择本地文件（可多选）"}
          </button>
        </div>

        <form class="path-bar" onSubmit={(e) => void handlePathSubmit(e)}>
          <input
            class="text-input mono"
            value={localPath()}
            onInput={(e) => setLocalPath(e.currentTarget.value)}
            placeholder="或粘贴本机文件路径加入队列，例如 examples/sample-data/clinic_minimal_demo.csv"
          />
          <button class="btn" type="submit" disabled={isBusy() || !localPath().trim()}>
            {busyAction() === "stage-path" ? "识别中..." : "+ 加入队列"}
          </button>
        </form>

        <Show when={stagedTables().length > 0}>
          <div class="staged-queue">
            <div class="staged-queue-head">
              <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
                <strong style={{ "font-size": "14px" }}>
                  待体检队列（{stagedTables().length} / 11 张表）
                </strong>
                <Show when={stagedTables().length > 1}>
                  <span class="staged-badge">多表联合体检 · 自动识别跨表交互关系</span>
                </Show>
              </div>
              <button
                class="btn btn-sm"
                disabled={isBusy()}
                onClick={() => clearStagedTables()}
              >
                清空队列
              </button>
            </div>

            <div class="staged-list">
              <For each={stagedTables()}>
                {(item) => (
                  <div class="staged-row">
                    <div class="staged-row-main">
                      <div class="staged-row-name" title={item.path || item.filename}>
                        {item.filename}
                      </div>
                      <div class="staged-row-meta tabular">
                        <span>{item.kind === "upload" ? "已上传暂存" : "本地路径"}</span>
                        <span>{item.format.toUpperCase()}</span>
                        <span>{formatBytes(item.sizeBytes)}</span>
                      </div>
                    </div>
                    <div class="staged-row-actions">
                      <Show when={item.sheets.length > 1}>
                        <select
                          class="sheet-select"
                          aria-label={`选择 ${item.filename} 的工作表`}
                          value={item.selectedSheet}
                          onChange={(e) => updateStagedTableSheet(item.id, e.currentTarget.value)}
                        >
                          <For each={item.sheets}>
                            {(s) => <option value={s}>{s}</option>}
                          </For>
                        </select>
                      </Show>
                      <button
                        class="btn btn-sm"
                        disabled={isBusy()}
                        onClick={() => removeStagedTable(item.id)}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                )}
              </For>
            </div>

            <div class="staged-footer">
              <button
                class="btn btn-teal"
                disabled={isBusy()}
                onClick={() => void submitStagedTables()}
              >
                {busyAction() === "open"
                  ? "正在统一体检..."
                  : stagedTables().length > 1
                    ? `开始统一体检（${stagedTables().length} 张表）`
                    : "开始体检"}
              </button>
            </div>
          </div>
        </Show>

        <Show when={demoDatasets().length > 0}>
          <hr class="hairline-divider" />
          <div class="section-header" style={{ "margin-bottom": "6px" }}>
            <h2 class="section-title">内置示例数据</h2>
            <span class="section-sub">点击加入待体检队列，可组合多张示例表联合体检</span>
          </div>
          <div class="demo-list">
            <For each={demoDatasets()}>
              {(item) => (
                <button
                  class="demo-item"
                  disabled={isBusy()}
                  onClick={() => void stageLocalPath(item.path)}
                >
                  <span class="demo-item-name">{item.fileName}</span>
                  <span class="demo-item-meta">
                    + 加入队列 · {item.format.toUpperCase()} · {formatBytes(item.sizeBytes)}
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>
      </div>

      <div class="surface-panel">
        <div class="section-header">
          <h2 class="section-title">最近治数记录</h2>
          <span class="section-sub tabular">{runs().length} 条</span>
        </div>

        <Show
          when={runs().length > 0}
          fallback={<p class="section-sub">暂无历史治数记录，打开任意数据表后会自动归档。</p>}
        >
          <div class="run-list">
            <For each={runs().slice(0, 14)}>
              {(run) => (
                <div class="run-row">
                  <div class="run-main">
                    <div class="run-title" title={run.sourceFile}>
                      {run.sourceFile}
                    </div>
                    <div class="run-meta tabular">
                      <Show when={(run.groupSize ?? 0) > 1}>
                        <span style={{ color: "var(--accent-ink)", "font-weight": 600 }}>
                          多表组 {run.groupSize} 张
                        </span>
                      </Show>
                      <Show when={run.healthScore !== null}>
                        <span>
                          健康分 {run.healthScore?.toFixed(1)} ({run.healthGrade})
                        </span>
                      </Show>
                      <span>待审 {run.pendingCount}</span>
                      <Show when={run.hasGate}>
                        <span style={{ color: "var(--teal-ink)", "font-weight": 600 }}>已编译闸门</span>
                      </Show>
                    </div>
                  </div>
                  <div class="run-actions">
                    <button
                      class="btn btn-sm"
                      disabled={isBusy()}
                      onClick={() => void openExistingRun(run.runId)}
                    >
                      打开
                    </button>
                    <button
                      class="btn btn-sm"
                      disabled={isBusy()}
                      onClick={() => void deleteRun(run.runId)}
                      title="删除此记录"
                    >
                      删除
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </div>
  );
}
