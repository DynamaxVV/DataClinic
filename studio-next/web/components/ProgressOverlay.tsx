import { For, Show } from "solid-js";
import { apiRequest } from "@web/api/client";
import { progress, pushToast, setProgress } from "@web/state/store";

export function ProgressOverlay() {
  const p = () => progress();
  const visible = () => Boolean(p()?.active);

  const handleCancel = async () => {
    const taskId = p()?.taskId;
    if (!taskId) return;
    try {
      await apiRequest("/api/progress/cancel", { method: "POST", body: { taskId } });
      pushToast("已发送停止请求", "info");
    } catch {
      setProgress(null);
    }
  };

  return (
    <Show when={visible()}>
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div class="section-header" style={{ "margin-bottom": "6px" }}>
            <h3 class="section-title">{p()!.stageLabel || "正在执行治数任务"}</h3>
            <span class="mono">{p()!.percent}%</span>
          </div>
          <p class="section-sub">{p()!.detailLabel}</p>

          <div class="progress-bar-track">
            <div class="progress-bar-fill" style={{ width: `${p()!.percent}%` }} />
          </div>

          <Show when={(p()?.logs.length ?? 0) > 0}>
            <div class="log-box">
              <For each={p()!.logs.slice(-10)}>
                {(entry) => (
                  <div>
                    [{entry.time}] {entry.message}
                  </div>
                )}
              </For>
            </div>
          </Show>

          <div style={{ display: "flex", "justify-content": "space-between", "margin-top": "14px", "align-items": "center" }}>
            <span class="section-sub tabular">已耗时 {(p()!.elapsedMs / 1000).toFixed(1)}s</span>
            <button class="btn btn-sm btn-danger" onClick={() => void handleCancel()}>
              取消任务
            </button>
          </div>
        </div>
      </div>
    </Show>
  );
}
