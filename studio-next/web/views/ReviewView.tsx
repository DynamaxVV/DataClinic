import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import type { CaseSummary, GroupCaseItem } from "@shared/types";
import { apiRequest } from "@web/api/client";
import {
  activeCaseId,
  activeEvidence,
  activeEvidenceRaw,
  busyAction,
  clearActiveEvidence,
  decideCase,
  evidenceError,
  evidenceLoading,
  groupCases,
  loadCaseEvidence,
  loadCaseEvidencePair,
  pushToast,
  refreshState,
  selectGroupCase,
  setActiveTab,
  setRevealRaw,
  studioState,
  switchingTable,
} from "@web/state/store";

type QueueFilter = "pending" | "all" | "resolved";
type EvidencePrivacyMode = "masked" | "raw" | "compare";

const TOKEN_LABELS: Record<string, string> = {
  "[REDUNDANT_COLUMN]": "全空冗余列（无业务数据）",
  "[DROPPED]": "整列剔除",
  "[QUARANTINED]": "移入隔离表",
  "[EXCLUDED]": "敏感列物理剥离",
  "[REDACTED]": "[已脱敏]",
};

function formatPreviewToken(val: unknown): string {
  if (val === null || val === undefined || val === "") return "NULL";
  const s = typeof val === "object" ? JSON.stringify(val) : String(val);
  return TOKEN_LABELS[s] ?? s;
}

export function ReviewView() {
  const [filter, setFilter] = createSignal<QueueFilter>("pending");
  const [tableFilter, setTableFilter] = createSignal<string>("all");
  const [privacyView, setPrivacyView] = createSignal<EvidencePrivacyMode>("masked");
  const [rejectOpen, setRejectOpen] = createSignal(false);
  const [rejectReason, setRejectReason] = createSignal("");
  const [distillBusy, setDistillBusy] = createSignal(false);

  const st = () => studioState();
  const groupTables = createMemo(() => st()?.tableGroup?.tables ?? []);
  const hasMultiTables = () => groupTables().length > 1;

  const isPending = (c: CaseSummary) =>
    c.status === "AWAITING_HUMAN" ||
    c.status === "RULE_DRAFTED" ||
    c.status === "DETECTED" ||
    c.status === "TRIALED";

  const allCases = createMemo<GroupCaseItem[]>(() => {
    const g = groupCases();
    if (g.length > 0) return g;
    const s = st();
    return (s?.cases ?? []).map((c) => ({
      ...c,
      runId: s?.runId ?? "",
      fileName: s?.sourceFile ?? "",
      isActiveTable: true,
    }));
  });

  const tableScopedCases = createMemo(() => {
    const tf = tableFilter();
    const list = allCases();
    if (tf === "all" || !hasMultiTables()) return list;
    return list.filter((c) => c.runId === tf);
  });

  const pendingTotal = createMemo(() => tableScopedCases().filter(isPending).length);

  const filteredCases = createMemo(() => {
    const all = tableScopedCases();
    if (filter() === "pending") return all.filter(isPending);
    if (filter() === "resolved") return all.filter((c) => !isPending(c));
    return all;
  });

  const currentCase = createMemo(() => {
    const list = filteredCases();
    if (list.length === 0) return null;
    const curRun = st()?.runId ?? "";
    const id = activeCaseId();
    return list.find((c) => c.caseId === id && c.runId === curRun) ?? list[0];
  });

  createEffect(() => {
    const c = currentCase();
    const mode = privacyView();
    if (!c) {
      clearActiveEvidence();
      return;
    }
    if (c.runId && st()?.runId && c.runId !== st()!.runId) {
      if (!switchingTable()) {
        void selectGroupCase(c.runId, c.caseId);
      }
      return;
    }
    setRevealRaw(mode === "raw");
    if (mode === "compare") {
      void loadCaseEvidencePair(c.caseId);
    } else {
      void loadCaseEvidence(c.caseId, mode === "raw");
    }
  });

  const stepSelection = (delta: number) => {
    const list = filteredCases();
    if (list.length === 0) return;
    const cur = currentCase();
    const idx = list.findIndex((c) => c.caseId === cur?.caseId && c.runId === cur?.runId);
    const nextIdx = (idx + delta + list.length) % list.length;
    const target = list[nextIdx];
    void selectGroupCase(target.runId, target.caseId);
    setRejectOpen(false);
  };

  onMount(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const c = currentCase();
      if (!c) return;

      const key = e.key.toLowerCase();
      if (key === "j") {
        e.preventDefault();
        stepSelection(1);
      } else if (key === "k") {
        e.preventDefault();
        stepSelection(-1);
      } else if (key === "a" && c.canApprove && c.allowedTransitions.includes("APPROVED")) {
        e.preventDefault();
        void decideCase(c.caseId, "APPROVED");
      } else if (key === "q" && c.canQuarantine && c.allowedTransitions.includes("QUARANTINED")) {
        e.preventDefault();
        void decideCase(c.caseId, "QUARANTINED");
      } else if (key === "u" && c.allowedTransitions.includes("AWAITING_HUMAN")) {
        e.preventDefault();
        void decideCase(c.caseId, "AWAITING_HUMAN");
      } else if (key === "r" && c.allowedTransitions.includes("REJECTED")) {
        e.preventDefault();
        setRejectOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  const handleRejectAndDistill = async (withDistill: boolean) => {
    const c = currentCase();
    const reason = rejectReason().trim();
    if (!c) return;
    if (withDistill && !reason) {
      pushToast("请填写业务判定理由，以便提炼可复用规则", "error");
      return;
    }

    setDistillBusy(true);
    try {
      const ok = await decideCase(c.caseId, "REJECTED", reason || "人工判定为合法业务数据");
      if (ok && withDistill) {
        await apiRequest("/api/rules/distill", {
          method: "POST",
          body: { caseId: c.caseId, reason },
        });
        await refreshState();
        pushToast("已驳回案卷并提炼规则草稿", "success");
      }
      setRejectOpen(false);
      setRejectReason("");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "规则提炼失败", "error");
    } finally {
      setDistillBusy(false);
    }
  };

  const statusMeta = (status: string): { label: string; cls: string } => {
    if (status === "APPROVED" || status === "AUTO_APPROVED" || status === "COMPILED") {
      return { label: "已批准修复", cls: "approved" };
    }
    if (status === "QUARANTINED") return { label: "已移入隔离", cls: "quarantined" };
    if (status === "REJECTED") return { label: "已驳回放行", cls: "rejected" };
    if (status === "RULE_DRAFTED") return { label: "规则草稿", cls: "pending" };
    return { label: "待人工复核", cls: "pending" };
  };

  const sampleColumns = createMemo(() => {
    const rows = activeEvidence()?.conflictSamples ?? [];
    if (rows.length === 0) return [];
    return Object.keys(rows[0]).filter((k) => k !== "_row_id").slice(0, 7);
  });

  return (
    <div class="review-layout">
      <aside class="case-queue">
        <div class="queue-header">
          <div style={{ display: "flex", "justify-content": "space-between", "align-items": "center" }}>
            <strong style={{ "font-size": "14px" }}>异常案卷队列</strong>
            <span class="section-sub tabular">{filteredCases().length} 项</span>
          </div>
          <Show when={hasMultiTables()}>
            <div class="table-filter-bar">
              <button
                class={`table-filter-pill ${tableFilter() === "all" ? "active" : ""}`}
                onClick={() => setTableFilter("all")}
              >
                全部表 ({groupTables().length})
              </button>
              <For each={groupTables()}>
                {(tbl) => (
                  <button
                    class={`table-filter-pill ${tableFilter() === tbl.runId ? "active" : ""}`}
                    title={tbl.fileName}
                    onClick={() => setTableFilter(tbl.runId)}
                  >
                    {tbl.fileName}
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="nav-tabs" style={{ width: "100%" }}>
            <button
              class={`nav-tab ${filter() === "pending" ? "active" : ""}`}
              style={{ flex: 1, "justify-content": "center" }}
              onClick={() => setFilter("pending")}
            >
              待审 ({pendingTotal()})
            </button>
            <button
              class={`nav-tab ${filter() === "all" ? "active" : ""}`}
              style={{ flex: 1, "justify-content": "center" }}
              onClick={() => setFilter("all")}
            >
              全部 ({tableScopedCases().length})
            </button>
            <button
              class={`nav-tab ${filter() === "resolved" ? "active" : ""}`}
              style={{ flex: 1, "justify-content": "center" }}
              onClick={() => setFilter("resolved")}
            >
              已决
            </button>
          </div>
        </div>

        <div class="queue-list">
          <Show
            when={filteredCases().length > 0}
            fallback={
              <div style={{ padding: "24px 16px", "text-align": "center" }}>
                <p class="section-sub" style={{ "margin-bottom": "12px" }}>
                  {filter() === "pending" ? "全部待审案卷已裁决完成" : "当前筛选下暂无案卷"}
                </p>
                <button class="btn btn-teal btn-sm" onClick={() => setActiveTab("delivery")}>
                  前往闸门编译交付
                </button>
              </div>
            }
          >
            <For each={filteredCases()}>
              {(c) => {
                const meta = statusMeta(c.status);
                const isSelected = () =>
                  currentCase()?.caseId === c.caseId && currentCase()?.runId === c.runId;
                return (
                  <button
                    class={`queue-item ${isSelected() ? "selected" : ""}`}
                    onClick={() => {
                      void selectGroupCase(c.runId, c.caseId);
                      setRejectOpen(false);
                    }}
                  >
                    <Show when={hasMultiTables() && c.fileName}>
                      <span
                        class={`case-table-tag ${c.runId === st()?.runId ? "active-table" : ""}`}
                        title={c.fileName}
                      >
                        {c.fileName}
                      </span>
                    </Show>
                    <span class="queue-item-title">{c.title}</span>
                    <div class="queue-item-meta">
                      <span class="mono">{c.columns.join(", ") || "表级规则"}</span>
                      <span class={`status-text ${meta.cls}`}>{meta.label}</span>
                    </div>
                  </button>
                );
              }}
            </For>
          </Show>
        </div>
      </aside>

      <section class="case-detail">
        <Show
          when={currentCase()}
          fallback={
            <div class="review-complete-card">
              <h2 class="review-complete-title">
                {filter() === "pending" ? "全部待审案卷已裁决完成" : "当前筛选下暂无案卷"}
              </h2>
              <p class="review-complete-sub">
                {filter() === "pending"
                  ? "所有异常项均已完成人工复核，可以前往闸门交付页编译可信数据视图并导出交付包。"
                  : "可切换上方筛选条件查看全部或已决案卷。"}
              </p>
              <div style={{ display: "flex", gap: "10px", "flex-wrap": "wrap", "justify-content": "center" }}>
                <button class="btn btn-teal" onClick={() => setActiveTab("delivery")}>
                  前往闸门编译交付
                </button>
                <Show when={filter() === "pending" && tableScopedCases().length > 0}>
                  <button class="btn" onClick={() => setFilter("resolved")}>
                    查看已决案卷
                  </button>
                </Show>
              </div>
            </div>
          }
        >
          {(c) => {
            const ev = () => activeEvidence();
            const isWorking = () => busyAction() !== null || switchingTable();
            return (
              <div>
                <div class="section-header" style={{ "margin-bottom": "8px" }}>
                  <div>
                    <Show when={hasMultiTables() && c().fileName}>
                      <div style={{ "margin-bottom": "6px" }}>
                        <span class="case-table-tag active-table">所属表：{c().fileName}</span>
                      </div>
                    </Show>
                    <h2 class="section-title" style={{ "font-size": "18px" }}>
                      {c().title}
                    </h2>
                    <p class="section-sub tabular" style={{ "margin-top": "4px" }}>
                      影响 {c().affectedCount ?? 0} 行 · 涉及字段：{c().columns.join("、") || "整表"} · 状态：
                      {statusMeta(c().status).label}
                    </p>
                  </div>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button class="btn btn-sm" onClick={() => stepSelection(1)}>
                      下一项 <span class="kbd-hint">J</span>
                    </button>
                  </div>
                </div>

                <Show when={Boolean(c().uiHints?.privacyReview)}>
                  <div class="verdict-box" style={{ "margin-top": "12px", background: "var(--amber-soft)", "border-color": "var(--amber)" }}>
                    <strong style={{ display: "block", "margin-bottom": "4px" }}>
                      预脱敏敏感列复核
                    </strong>
                    <div style={{ "font-size": "13px" }}>
                      该列包含已预脱敏样式样本，请确认在洁净视图中是放行展示还是强制物理剥离。
                    </div>
                  </div>
                </Show>

                <div class="decision-bar">
                  <Show
                    when={Boolean(c().uiHints?.privacyReview)}
                    fallback={
                      <>
                        <Show when={c().canApprove && c().allowedTransitions.includes("APPROVED")}>
                          <button
                            class="btn btn-teal"
                            disabled={isWorking()}
                            onClick={() => void decideCase(c().caseId, "APPROVED")}
                          >
                            批准修复 <span class="kbd-hint">A</span>
                          </button>
                        </Show>
                        <Show when={c().canQuarantine && c().allowedTransitions.includes("QUARANTINED")}>
                          <button
                            class="btn btn-primary"
                            disabled={isWorking()}
                            onClick={() => void decideCase(c().caseId, "QUARANTINED")}
                          >
                            移入隔离表 <span class="kbd-hint">Q</span>
                          </button>
                        </Show>
                      </>
                    }
                  >
                    <button
                      class="btn btn-teal"
                      disabled={isWorking()}
                      onClick={() =>
                        void decideCase(c().caseId, "APPROVED", "确认已脱敏可放行", "allow_expose")
                      }
                    >
                      确认放行此列
                    </button>
                    <button
                      class="btn btn-primary"
                      disabled={isWorking()}
                      onClick={() =>
                        void decideCase(c().caseId, "QUARANTINED", "强制物理剥离敏感列", "force_exclude")
                      }
                    >
                      强制剥离敏感列
                    </button>
                  </Show>
                  <Show when={c().allowedTransitions.includes("REJECTED")}>
                    <button
                      class="btn"
                      disabled={isWorking()}
                      onClick={() => setRejectOpen(!rejectOpen())}
                    >
                      驳回并沉淀规则 <span class="kbd-hint">R</span>
                    </button>
                  </Show>
                  <Show when={c().allowedTransitions.includes("AWAITING_HUMAN")}>
                    <button
                      class="btn"
                      disabled={isWorking()}
                      onClick={() => void decideCase(c().caseId, "AWAITING_HUMAN")}
                    >
                      撤销裁决 <span class="kbd-hint">U</span>
                    </button>
                  </Show>
                </div>

                <Show when={rejectOpen()}>
                  <div class="rule-drawer">
                    <div class="section-header" style={{ "margin-bottom": "8px" }}>
                      <strong style={{ "font-size": "14px" }}>驳回理由与规则飞轮</strong>
                      <span class="section-sub">说明为何这是合法业务数据，下月同口径数据自动免误报</span>
                    </div>
                    <textarea
                      class="textarea-input"
                      value={rejectReason()}
                      onInput={(e) => setRejectReason(e.currentTarget.value)}
                      placeholder="例如：本表 0 元代表免费体验订单，属于正常业务值，不应视为缺失值"
                    />
                    <div style={{ display: "flex", gap: "8px", "margin-top": "10px", "justify-content": "flex-end" }}>
                      <button class="btn btn-sm" onClick={() => setRejectOpen(false)}>
                        取消
                      </button>
                      <button
                        class="btn btn-sm"
                        disabled={distillBusy()}
                        onClick={() => void handleRejectAndDistill(false)}
                      >
                        仅驳回
                      </button>
                      <button
                        class="btn btn-sm btn-primary"
                        disabled={distillBusy()}
                        onClick={() => void handleRejectAndDistill(true)}
                      >
                        {distillBusy() ? "提炼中..." : "驳回并提炼规则"}
                      </button>
                    </div>
                  </div>
                </Show>

                <div class="preview-control-bar">
                  <div class="nav-tabs">
                    <button
                      class={`nav-tab ${privacyView() === "masked" ? "active" : ""}`}
                      onClick={() => setPrivacyView("masked")}
                    >
                      脱敏后（安全预览）
                    </button>
                    <button
                      class={`nav-tab ${privacyView() === "raw" ? "active" : ""}`}
                      onClick={() => setPrivacyView("raw")}
                    >
                      脱敏前（本机明文）
                    </button>
                    <button
                      class={`nav-tab ${privacyView() === "compare" ? "active" : ""}`}
                      onClick={() => setPrivacyView("compare")}
                    >
                      脱敏前后对比
                    </button>
                  </div>
                  <Show when={privacyView() !== "masked"}>
                    <span class="local-raw-badge">仅本机展示 · 零字节出域</span>
                  </Show>
                </div>

                <Show
                  when={!evidenceLoading()}
                  fallback={<p class="section-sub">正在加载案卷证据...</p>}
                >
                  <Show when={evidenceError()}>
                    <div class="verdict-box blocked" style={{ "margin-bottom": "16px" }}>
                      <strong>证据加载失败：</strong>
                      <span>{evidenceError()}</span>
                      <button
                        class="btn btn-sm"
                        style={{ "margin-left": "12px" }}
                        onClick={() => {
                          if (privacyView() === "compare") void loadCaseEvidencePair(c().caseId);
                          else void loadCaseEvidence(c().caseId, privacyView() === "raw");
                        }}
                      >
                        重试
                      </button>
                    </div>
                  </Show>

                  <Show when={ev()?.rootCause || ev()?.suggestion}>
                    <div style={{ display: "grid", gap: "10px", "margin-bottom": "18px" }}>
                      <Show when={ev()?.rootCause}>
                        <div>
                          <strong style={{ "font-size": "13px" }}>根因诊断：</strong>
                          <span style={{ color: "var(--ink-2)" }}>{ev()!.rootCause}</span>
                        </div>
                      </Show>
                      <Show when={ev()?.suggestion}>
                        <div>
                          <strong style={{ "font-size": "13px" }}>治理建议：</strong>
                          <span style={{ color: "var(--ink-2)" }}>{ev()!.suggestion}</span>
                        </div>
                      </Show>
                    </div>
                  </Show>

                  <Show when={(ev()?.recommendedOps?.length ?? 0) > 0}>
                    <div style={{ "margin-bottom": "18px" }}>
                      <h3 class="section-title" style={{ "font-size": "14px", "margin-bottom": "8px" }}>
                        推荐治理操作
                      </h3>
                      <div class="check-list">
                        <For each={ev()!.recommendedOps}>
                          {(op) => (
                            <div class="check-row">
                              <span class="mono" style={{ "font-weight": 600 }}>{op.op}</span>
                              <span style={{ color: "var(--ink-2)" }}>{op.summary}</span>
                            </div>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>

                  <Show when={(ev()?.trialDiffs?.length ?? 0) > 0}>
                    <h3 class="section-title" style={{ "font-size": "14px", "margin-bottom": "8px" }}>
                      沙箱试算预览（治理前 vs 治理后）
                    </h3>
                    <div class="matrix-table-wrap" style={{ "margin-bottom": "20px" }}>
                      <table class="clean-table">
                        <thead>
                          <tr>
                            <th>行标识</th>
                            <th>涉及字段</th>
                            <th>治理前</th>
                            <th>治理后</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={ev()!.trialDiffs.slice(0, 8)}>
                            {(diff, idx) => {
                              const rawDiff = () => activeEvidenceRaw()?.trialDiffs?.[idx()];
                              const beforeText = formatPreviewToken(diff.before);
                              const afterText = formatPreviewToken(diff.after);
                              const rawBeforeText = () =>
                                rawDiff() ? formatPreviewToken(rawDiff()!.before) : beforeText;
                              return (
                                <tr>
                                  <td class="mono">{diff.rowId ?? diff.rawRowId ?? "整列"}</td>
                                  <td class="mono" style={{ "font-weight": 600 }}>{diff.column ?? "-"}</td>
                                  <td>
                                    <Show
                                      when={privacyView() === "compare" && rawBeforeText() !== beforeText}
                                      fallback={<span class="diff-before">{beforeText}</span>}
                                    >
                                      <span class="sample-cell-diff">
                                        <span class="cmp-raw">{rawBeforeText()}</span>
                                        <span class="cmp-arrow">→</span>
                                        <span class="cmp-masked">{beforeText}</span>
                                      </span>
                                    </Show>
                                  </td>
                                  <td>
                                    <span class="diff-after">{afterText}</span>
                                  </td>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>

                  <Show when={sampleColumns().length > 0}>
                    <h3 class="section-title" style={{ "font-size": "14px", "margin-bottom": "8px" }}>
                      异常样本记录
                      <Show when={privacyView() === "compare"}>
                        <span class="section-sub" style={{ "margin-left": "8px", "font-weight": 400 }}>
                          （高亮展示脱敏前 → 脱敏后变化单元格）
                        </span>
                      </Show>
                    </h3>
                    <div class="matrix-table-wrap">
                      <table class="clean-table">
                        <thead>
                          <tr>
                            <For each={sampleColumns()}>
                              {(col) => (
                                <th
                                  class={`mono ${c().columns.includes(col) ? "affected-col-head" : ""}`}
                                >
                                  {col}
                                </th>
                              )}
                            </For>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={(ev()?.conflictSamples ?? []).slice(0, 6)}>
                            {(row, idx) => {
                              const rawSample = () => {
                                const list = activeEvidenceRaw()?.conflictSamples ?? [];
                                if (row._row_id !== undefined) {
                                  const found = list.find((r) => r._row_id === row._row_id);
                                  if (found) return found;
                                }
                                return list[idx()];
                              };
                              return (
                                <tr>
                                  <For each={sampleColumns()}>
                                    {(col) => {
                                      const maskedText = formatPreviewToken(row[col]);
                                      const rawText = () =>
                                        rawSample() ? formatPreviewToken(rawSample()![col]) : maskedText;
                                      const isAffected = c().columns.includes(col);
                                      return (
                                        <td class={`mono ${isAffected ? "affected-col-cell" : ""}`}>
                                          <Show
                                            when={privacyView() === "compare" && rawText() !== maskedText}
                                            fallback={
                                              maskedText === "NULL" ? (
                                                <span class="cell-null">NULL</span>
                                              ) : maskedText.includes("脱敏") || /^<[^>]+>$/.test(maskedText) ? (
                                                <span class="cell-redacted">{maskedText}</span>
                                              ) : (
                                                maskedText
                                              )
                                            }
                                          >
                                            <span class="sample-cell-diff">
                                              <span class="cmp-raw" title={`脱敏前：${rawText()}`}>
                                                {rawText()}
                                              </span>
                                              <span class="cmp-arrow">→</span>
                                              <span class="cmp-masked" title={`脱敏后：${maskedText}`}>
                                                {maskedText}
                                              </span>
                                            </span>
                                          </Show>
                                        </td>
                                      );
                                    }}
                                  </For>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>

                  <Show
                    when={
                      !evidenceError() &&
                      !ev()?.rootCause &&
                      !ev()?.suggestion &&
                      (ev()?.recommendedOps?.length ?? 0) === 0 &&
                      (ev()?.trialDiffs?.length ?? 0) === 0 &&
                      sampleColumns().length === 0
                    }
                  >
                    <p class="section-sub">
                      该案卷为表级/列级结构异常，无额外逐行样本预览，可直接根据上方摘要进行裁决。
                    </p>
                  </Show>
                </Show>
              </div>
            );
          }}
        </Show>
      </section>
    </div>
  );
}
