import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { getStudioToken } from "@web/api/client";
import {
  busyAction,
  compileGate,
  deliveryResult,
  demoSqlProbes,
  exportDelivery,
  mcpConfigs,
  probeResult,
  pushToast,
  refreshDeliveryMeta,
  runSqlProbe,
  runTamperDrill,
  studioState,
  tamperResult,
  verifyResult,
} from "@web/state/store";

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DeliveryView() {
  const [sql, setSql] = createSignal("SELECT COUNT(*) AS clean_rows FROM clean_verified_view");
  const [mcpClientId, setMcpClientId] = createSignal<string>("");

  const st = () => studioState();
  const isBusy = () => busyAction() !== null;

  createEffect(() => {
    const current = st();
    if (current?.gateAvailable) {
      void refreshDeliveryMeta();
    }
  });

  createEffect(() => {
    const list = mcpConfigs();
    if (list.length > 0 && !list.some((item) => item.id === mcpClientId())) {
      setMcpClientId(list[0].id);
    }
  });

  const gateStatus = createMemo(() => {
    const current = st();
    const gateAvailable = Boolean(current?.gateAvailable);
    const matches = Boolean(current?.deliveryReadiness?.gateMatchesCurrentManifest);
    if (gateAvailable && matches) {
      return {
        kind: "compiled" as const,
        badge: "已编译 · 与最新裁决同步",
        detail: "当前 DuckDB 可信闸门已生效且与最新人工裁决完全一致，可直接供下游 AI Agent 只读查询与导出交付包。",
        primaryLabel: "重新编译闸门",
        isPrimaryAccent: false,
      };
    }
    if (gateAvailable && !matches) {
      return {
        kind: "stale" as const,
        badge: "已编译 · 有新裁决待同步",
        detail: "检测到历史闸门之后新增或变更了案卷裁决，请重新编译闸门以使最新裁决生效。",
        primaryLabel: "重新编译以同步裁决",
        isPrimaryAccent: true,
      };
    }
    return {
      kind: "uncompiled" as const,
      badge: "尚未编译闸门",
      detail: current?.pendingCount
        ? `尚有 ${current.pendingCount} 项待审案卷；完成复核后编译，或选择「保留待审并编译」生成只读闸门。`
        : "所有案卷已裁决完毕，点击右侧按钮编译生成防篡改 DuckDB 只读闸门。",
      primaryLabel: "编译可信闸门",
      isPrimaryAccent: true,
    };
  });

  const activeMcpFormat = createMemo(() => {
    const list = mcpConfigs();
    if (list.length === 0) return null;
    return list.find((item) => item.id === mcpClientId()) ?? list[0];
  });

  const handleCopy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      pushToast(`已复制 ${label}`, "success");
    } catch {
      pushToast("复制失败，请手动选中复制", "error");
    }
  };

  const handleDownloadMcpFile = async () => {
    const fmt = activeMcpFormat();
    if (!fmt) return;
    const fileName = fmt.fileName || `mcp.${fmt.id}.json`;
    const blob = new Blob([fmt.content], { type: "text/plain;charset=utf-8" });
    const nativeSave = (
      window as unknown as {
        __dataclinicSaveBlob?: (
          b: Blob,
          name: string,
        ) => Promise<{ status?: string; error?: string } | undefined>;
      }
    ).__dataclinicSaveBlob;
    if (typeof nativeSave === "function") {
      const res = await nativeSave(blob, fileName);
      if (res?.status === "saved") {
        pushToast(`已导出配置文件：${fileName}`, "success");
      } else if (res?.status === "error") {
        pushToast(`导出失败：${res.error ?? "SAVE_FAILED"}`, "error");
      }
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    pushToast(`已导出配置文件：${fileName}`, "success");
  };

  const downloadWithAuth = (url: string) => {
    const params = new URLSearchParams();
    const token = getStudioToken();
    const sessionId = st()?.sessionId;
    if (token) params.set("token", token);
    if (sessionId) params.set("sessionId", sessionId);
    const qs = params.toString();
    if (!qs) return url;
    const sep = url.includes("?") ? "&" : "?";
    return `${url}${sep}${qs}`;
  };

  return (
    <div class="delivery-page">
      {/* Row 1: Full-width Gate Compilation Status Banner */}
      <div class={`surface-panel gate-banner ${gateStatus().kind}`}>
        <div class="gate-banner-top">
          <div class="gate-banner-info">
            <div class="gate-status-row">
              <h2 class="section-title" style={{ "font-size": "18px" }}>
                可信数据闸门编译与放行状态
              </h2>
              <span class={`gate-status-pill ${gateStatus().kind}`}>{gateStatus().badge}</span>
            </div>
            <p class="section-sub tabular">{gateStatus().detail}</p>
          </div>
          <div class="gate-banner-actions">
            <button
              class={`btn ${gateStatus().isPrimaryAccent ? "btn-primary" : ""}`}
              disabled={isBusy()}
              onClick={() => void compileGate(false)}
            >
              {busyAction() === "compile" ? "编译中..." : gateStatus().primaryLabel}
            </button>
            <Show when={(st()?.pendingCount ?? 0) > 0}>
              <button
                class="btn"
                disabled={isBusy()}
                onClick={() => void compileGate(true)}
              >
                保留待审并编译
              </button>
            </Show>
          </div>
        </div>

        <div class="gate-metrics-strip">
          <div class="gate-metric-item">
            <span class="gate-metric-label">放行洁净行</span>
            <span class="gate-metric-val teal">{st()?.conservation.clean ?? 0}</span>
          </div>
          <div class="gate-metric-item">
            <span class="gate-metric-label">隔离异常行</span>
            <span class="gate-metric-val amber">{st()?.conservation.quarantined ?? 0}</span>
          </div>
          <div class="gate-metric-item">
            <span class="gate-metric-label">脱敏屏蔽列</span>
            <span class="gate-metric-val">
              {st()?.deliveryReadiness.excludedColumns.length ?? 0} 列
            </span>
          </div>
          <div class="gate-metric-item">
            <span class="gate-metric-label">本地 NER 引擎</span>
            <span class="gate-metric-val">
              {st()?.deliveryReadiness.nerEngine === "onnx-local" ? "ONNX 本地" : "正则兜底"}
            </span>
          </div>
          <div class="gate-metric-item">
            <span class="gate-metric-label">审计哈希链</span>
            <span
              class={`gate-metric-val ${
                st()?.auditSummary.valid ? "teal" : st()?.gateAvailable ? "danger" : ""
              }`}
            >
              {st()?.auditSummary.entryCount
                ? `${st()?.auditSummary.valid ? "完整" : "异常"} · ${st()?.auditSummary.entryCount} 条`
                : "待编译"}
            </span>
          </div>
        </div>
      </div>

      {/* Row 2: Balanced 2-Column Console (SQL Probe Left | Verify + Export Right) */}
      <div class="delivery-grid">
        <div class="surface-panel">
          <div class="section-header">
            <div>
              <h3 class="section-title">SQL 红绿盾实时探针</h3>
              <p class="section-sub">
                验证下游 AI Agent 只能查询洁净视图，越权查原表、敏感列、混指标聚合或 DDL 将被 5 级 AST 管道拦截。
              </p>
            </div>
          </div>

          <div class="probe-preset-bar">
            <For each={demoSqlProbes()}>
              {(preset) => (
                <button
                  class={`btn btn-sm ${preset.expectBlocked ? "" : "btn-teal"}`}
                  disabled={!st()?.gateAvailable || isBusy()}
                  onClick={() => {
                    setSql(preset.sql);
                    void runSqlProbe(preset.sql);
                  }}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>

          <textarea
            class="sql-editor"
            value={sql()}
            onInput={(e) => setSql(e.currentTarget.value)}
            placeholder="输入任意 SQL 测试只读闸门拦截效果..."
          />

          <div style={{ display: "flex", "justify-content": "flex-end", "margin-top": "10px" }}>
            <button
              class="btn btn-teal"
              disabled={!st()?.gateAvailable || isBusy() || !sql().trim()}
              onClick={() => void runSqlProbe(sql())}
            >
              {busyAction() === "probe" ? "执行中..." : "执行 SQL 探针"}
            </button>
          </div>

          <Show when={probeResult()}>
            {(res) => (
              <div>
                <div class="ast-pipeline">
                  <For each={res().astPipeline ?? []}>
                    {(step) => <div class={`ast-step ${step.status}`}>{step.label}</div>}
                  </For>
                </div>

                <div class={`verdict-box ${res().allowed ? "allowed" : "blocked"}`}>
                  <strong style={{ display: "block", "margin-bottom": "4px" }}>
                    {res().allowed ? "放行：查询符合只读与语义边界" : `拦截：${res().code ?? "BLOCKED"}`}
                  </strong>
                  <Show when={res().humanReason || res().message}>
                    <div style={{ "font-size": "13px" }}>{res().humanReason ?? res().message}</div>
                  </Show>
                  <Show when={res().bareTableRisk}>
                    <div class="section-sub" style={{ "margin-top": "6px" }}>
                      裸表风险：{res().bareTableRisk}
                    </div>
                  </Show>
                  <Show when={res().suggestedSafeSql}>
                    <div class="section-sub" style={{ "margin-top": "6px", display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
                      <span>建议合规写法：<code class="mono">{res().suggestedSafeSql}</code></span>
                      <button
                        class="btn btn-sm"
                        onClick={() => {
                          if (res().suggestedSafeSql) setSql(res().suggestedSafeSql!);
                        }}
                      >
                        填入编辑器
                      </button>
                    </div>
                  </Show>
                </div>

                <Show when={res().allowed && (res().rows?.length ?? 0) > 0}>
                  <div class="matrix-table-wrap" style={{ "margin-top": "12px" }}>
                    <table class="clean-table">
                      <thead>
                        <tr>
                          <For each={res().columns ?? []}>{(col) => <th class="mono">{col}</th>}</For>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={(res().rows ?? []).slice(0, 10)}>
                          {(row) => (
                            <tr>
                              <For each={res().columns ?? []}>
                                {(col) => <td class="mono">{String(row[col] ?? "NULL")}</td>}
                              </For>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </Show>
              </div>
            )}
          </Show>
        </div>

        <div class="delivery-side-col">
          <div class="surface-panel">
            <div class="section-header" style={{ "margin-bottom": "8px" }}>
              <h3 class="section-title">密码学验真与防篡改演练</h3>
              <button
                class="btn btn-sm"
                disabled={!st()?.gateAvailable || isBusy()}
                onClick={() => void runTamperDrill()}
              >
                {busyAction() === "tamper" ? "演练中..." : "一键防篡改演练"}
              </button>
            </div>

            <Show
              when={verifyResult()}
              fallback={<p class="section-sub">编译闸门后自动执行 6 项完整性校验。</p>}
            >
              {(v) => (
                <div class="check-list">
                  <For each={v().checks}>
                    {(ch) => (
                      <div class="check-row">
                        <span>{ch.label}</span>
                        <span
                          class="mono"
                          style={{
                            color: ch.passed ? "var(--ok-ink)" : "var(--danger-ink)",
                            "font-weight": 600,
                          }}
                        >
                          {ch.passed ? "PASS" : ch.status.toUpperCase()}
                        </span>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </Show>

            <Show when={tamperResult()}>
              {(t) => (
                <div class="verdict-box allowed" style={{ "margin-top": "12px" }}>
                  <strong>
                    {t().tamperedDetected ? "防篡改验证通过：已精准捕获副本篡改" : "演练完成"}
                  </strong>
                  <div class="section-sub" style={{ "margin-top": "4px" }}>
                    原闸门文件未受任何影响，验真错误码：{t().errorCode ?? "CHAIN_BROKEN"}
                  </div>
                </div>
              )}
            </Show>
          </div>

          <div class="surface-panel">
            <div class="section-header" style={{ "margin-bottom": "8px" }}>
              <h3 class="section-title">导出洁净交付包与审计回放</h3>
            </div>
            <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
              <button
                class="btn btn-teal btn-sm"
                disabled={!st()?.gateAvailable || isBusy()}
                onClick={() => void exportDelivery("all")}
              >
                {busyAction() === "export" ? "打包中..." : "生成完整交付包 (XLSX + CSV + Replay)"}
              </button>
              <Show when={st()?.gateAvailable}>
                <a
                  class="btn btn-sm"
                  href={downloadWithAuth("/api/export-replay")}
                  download="audit_replay.html"
                  style={{ "text-decoration": "none" }}
                >
                  下载单文件审计回放
                </a>
              </Show>
            </div>

            <Show when={(deliveryResult()?.files.length ?? 0) > 0}>
              <div class="check-list" style={{ "margin-top": "12px" }}>
                <For each={deliveryResult()!.files}>
                  {(f) => (
                    <div class="check-row">
                      <div class="export-file-meta">
                        <span class="mono">{f.fileName}</span>
                        <span class="section-sub mono">{formatFileSize(f.sizeBytes)}</span>
                      </div>
                      <a
                        class="btn btn-sm"
                        href={downloadWithAuth(f.downloadUrl)}
                        download={f.fileName}
                        style={{ "text-decoration": "none" }}
                      >
                        下载
                      </a>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </div>
      </div>

      {/* Row 3: Full-width Multi-Client MCP Integration Panel */}
      <div class="surface-panel mcp-panel">
        <div class="section-header" style={{ "margin-bottom": "10px" }}>
          <div>
            <h3 class="section-title">AI 客户端 MCP 接入</h3>
            <p class="section-sub">
              支持 Cherry Studio、Claude / Cursor / Windsurf、Codex、VS Code 等主流客户端一键粘贴或导出配置文件。
            </p>
          </div>
          <Show when={activeMcpFormat()}>
            {(fmt) => (
              <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
                <button class="btn btn-sm" onClick={handleDownloadMcpFile}>
                  下载 {fmt().fileName}
                </button>
                <button
                  class="btn btn-teal btn-sm"
                  onClick={() => void handleCopy(fmt().content, `${fmt().label} MCP 配置`)}
                >
                  复制配置
                </button>
              </div>
            )}
          </Show>
        </div>

        <Show
          when={mcpConfigs().length > 0 && activeMcpFormat()}
          fallback={
            <p class="section-sub" style={{ margin: "6px 0 0" }}>
              {st()?.gateAvailable
                ? "正在加载多客户端 MCP 接入配置..."
                : "编译可信闸门后自动生成多客户端 MCP 接入配置。"}
            </p>
          }
        >
          <div class="nav-tabs" style={{ "flex-wrap": "wrap" }}>
            <For each={mcpConfigs()}>
              {(fmt) => (
                <button
                  class={`nav-tab ${activeMcpFormat()?.id === fmt.id ? "active" : ""}`}
                  onClick={() => setMcpClientId(fmt.id)}
                >
                  {fmt.label}
                </button>
              )}
            </For>
          </div>

          <Show when={activeMcpFormat()?.hint}>
            <div class="mcp-hint-box">{activeMcpFormat()!.hint}</div>
          </Show>

          <pre class="code-block mcp-code-block">{activeMcpFormat()!.content}</pre>
        </Show>
      </div>
    </div>
  );
}
