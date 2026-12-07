import { For, Show } from "solid-js";
import type { StudioTab } from "@shared/types";
import {
  activeTab,
  applyTheme,
  groupTotalPending,
  lastCacheStatus,
  lastLatencyMs,
  openExistingRun,
  presenter,
  setActiveTab,
  setSettingsOpen,
  studioState,
  theme,
  togglePresenter,
} from "@web/state/store";

export function Topbar() {
  const st = () => studioState();
  const hasSession = () => Boolean(st()?.hasSession);

  const tabs: Array<{ id: StudioTab; label: string; requiresSession: boolean }> = [
    { id: "launcher", label: "工作台", requiresSession: false },
    { id: "overview", label: "数据体检", requiresSession: true },
    { id: "review", label: "案卷复核", requiresSession: true },
    { id: "delivery", label: "闸门交付", requiresSession: true },
  ];

  const handleSheetChange = (sheet: string) => {
    const runId = st()?.runId;
    if (!runId) return;
    void openExistingRun(runId, sheet, { keepTab: true });
  };

  return (
    <header class="topbar">
      <div class="topbar-left">
        <button class="brand" onClick={() => setActiveTab(hasSession() ? "overview" : "launcher")}>
          <img class="brand-logo" src="/assets-brand/logo.png" alt="DataClinic" />
          <span class="brand-name">DataClinic</span>
        </button>

        <Show when={hasSession()}>
          <div class="session-context">
            <Show
              when={(st()?.tableGroup?.tables.length ?? 0) > 1}
              fallback={
                <span class="session-file" title={st()?.sourceFile}>
                  {st()?.sourceFile}
                </span>
              }
            >
              <select
                class="sheet-select table-group-select"
                aria-label="切换多表组中的表"
                value={st()?.tableGroup?.activeRunId ?? st()?.runId ?? ""}
                onChange={(e) => {
                  const nextRunId = e.currentTarget.value;
                  if (nextRunId && nextRunId !== st()?.runId) {
                    void openExistingRun(nextRunId, undefined, { keepTab: true });
                  }
                }}
              >
                <For each={st()?.tableGroup?.tables ?? []}>
                  {(t) => (
                    <option value={t.runId}>
                      {t.fileName}
                      {typeof t.healthScore === "number" ? ` · ${t.healthScore.toFixed(0)}分` : ""}
                      {` · 待审 ${t.pendingCount}`}
                    </option>
                  )}
                </For>
              </select>
            </Show>
            <Show when={(st()?.availableSheets.length ?? 0) > 1}>
              <select
                class="sheet-select"
                aria-label="切换工作表"
                value={st()?.sheetName ?? ""}
                onChange={(e) => handleSheetChange(e.currentTarget.value)}
              >
                <For each={st()?.availableSheets ?? []}>
                  {(sheet) => <option value={sheet}>{sheet}</option>}
                </For>
              </select>
            </Show>
          </div>
        </Show>
      </div>

      <nav class="nav-tabs" aria-label="主视图切换">
        <For each={tabs}>
          {(tab) => (
            <button
              class={`nav-tab ${activeTab() === tab.id ? "active" : ""}`}
              disabled={tab.requiresSession && !hasSession()}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              <Show when={tab.id === "review" && Math.max(groupTotalPending(), st()?.pendingCount ?? 0) > 0}>
                <span class="nav-count">{Math.max(groupTotalPending(), st()?.pendingCount ?? 0)}</span>
              </Show>
            </button>
          )}
        </For>
      </nav>

      <div class="topbar-right">
        <span
          class="speed-readout"
          title={`最近响应耗时 ${lastLatencyMs()}ms (${lastCacheStatus()})`}
        >
          {lastLatencyMs() > 0 ? `${lastLatencyMs()}ms · ${lastCacheStatus()}` : "READY"}
        </span>

        <button
          id="presenter-toggle"
          class={`icon-btn ${presenter() ? "active" : ""}`}
          onClick={togglePresenter}
          title="演示放大模式"
        >
          演示
        </button>

        <button
          id="theme-toggle"
          class="icon-btn"
          onClick={() => applyTheme(theme() === "light" ? "dark" : "light")}
          title="切换深色/浅色主题"
        >
          {theme() === "light" ? "深色" : "浅色"}
        </button>

        <button class="icon-btn" onClick={() => setSettingsOpen(true)} title="模型与隐私设置">
          设置
        </button>
      </div>
    </header>
  );
}
