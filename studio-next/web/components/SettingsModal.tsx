import { For, Show, createEffect, createSignal } from "solid-js";
import type { PrivacyMode } from "@shared/types";
import { apiRequest } from "@web/api/client";
import { pushToast, refreshState, setSettingsOpen, settingsOpen, studioState } from "@web/state/store";

export function SettingsModal() {
  const [mode, setMode] = createSignal<PrivacyMode>("offline");
  const [endpoint, setEndpoint] = createSignal("");
  const [modelId, setModelId] = createSignal("");
  const [apiKey, setApiKey] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [testing, setTesting] = createSignal(false);
  const [testMessage, setTestMessage] = createSignal<string | null>(null);

  createEffect(() => {
    const cfg = studioState()?.llmConfig;
    if (settingsOpen() && cfg) {
      setMode(cfg.privacyMode);
      setEndpoint(cfg.endpoint);
      setModelId(cfg.modelId);
      setApiKey("");
      setTestMessage(null);
    }
  });

  const handleSave = async () => {
    setSaving(true);
    try {
      await apiRequest("/api/settings/llm", {
        method: "POST",
        body: {
          privacyMode: mode(),
          distillMode: mode(),
          endpoint: endpoint().trim(),
          modelId: modelId().trim(),
          ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
        },
      });
      await refreshState();
      pushToast("模型与隐私配置已保存", "success");
      setSettingsOpen(false);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "保存设置失败", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestMessage(null);
    try {
      const { data } = await apiRequest<{ reachable: boolean; latencyMs: number; message?: string }>(
        "/api/settings/llm/test",
        {
          method: "POST",
          body: {
            mode: mode(),
            endpoint: endpoint().trim(),
            modelId: modelId().trim(),
            ...(apiKey().trim() ? { apiKey: apiKey().trim() } : {}),
          },
        },
      );
      setTestMessage(
        data.reachable
          ? `连通成功（${data.latencyMs}ms）`
          : `连接失败：${data.message ?? "请检查地址与密钥"}`,
      );
    } catch (err) {
      setTestMessage(err instanceof Error ? err.message : "测试失败");
    } finally {
      setTesting(false);
    }
  };

  return (
    <Show when={settingsOpen()}>
      <div class="modal-backdrop" onClick={() => setSettingsOpen(false)}>
        <div class="modal-sheet" onClick={(e) => e.stopPropagation()}>
          <div class="section-header">
            <h3 class="section-title">模型与隐私边界设置</h3>
            <button class="btn btn-sm" onClick={() => setSettingsOpen(false)}>
              关闭
            </button>
          </div>

          <div style={{ display: "flex", "flex-direction": "column", gap: "14px" }}>
            <div>
              <label class="stat-label" style={{ display: "block", "margin-bottom": "6px" }}>
                出域隐私模式
              </label>
              <div class="nav-tabs" style={{ width: "100%" }}>
                {(["offline", "redacted", "local-llm"] as const).map((m) => (
                  <button
                    class={`nav-tab ${mode() === m ? "active" : ""}`}
                    style={{ flex: 1, "justify-content": "center" }}
                    onClick={() => setMode(m)}
                  >
                    {m === "offline" ? "纯离线" : m === "redacted" ? "脱敏出域" : "本地模型"}
                  </button>
                ))}
              </div>
            </div>

            <Show when={(studioState()?.llmConfig.presets.length ?? 0) > 0}>
              <div>
                <label class="stat-label" style={{ display: "block", "margin-bottom": "6px" }}>
                  快速预设
                </label>
                <div style={{ display: "flex", "flex-wrap": "wrap", gap: "6px" }}>
                  <For each={studioState()?.llmConfig.presets ?? []}>
                    {(preset) => (
                      <button
                        class="btn btn-sm"
                        onClick={() => {
                          setEndpoint(preset.endpoint);
                          setModelId(preset.modelId);
                          setMode(preset.recommendedMode);
                        }}
                      >
                        {preset.label.split(" ")[0]}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <div>
              <label class="stat-label" style={{ display: "block", "margin-bottom": "4px" }}>
                OpenAI 兼容接口地址
              </label>
              <input
                class="text-input mono"
                value={endpoint()}
                onInput={(e) => setEndpoint(e.currentTarget.value)}
                placeholder="http://127.0.0.1:11434/v1"
              />
            </div>

            <div>
              <label class="stat-label" style={{ display: "block", "margin-bottom": "4px" }}>
                模型名称
              </label>
              <input
                class="text-input mono"
                value={modelId()}
                onInput={(e) => setModelId(e.currentTarget.value)}
                placeholder="deepseek-flash"
              />
            </div>

            <div>
              <label class="stat-label" style={{ display: "block", "margin-bottom": "4px" }}>
                API Key（当前：{studioState()?.llmConfig.hasApiKey ? studioState()!.llmConfig.apiKeyMasked : "未配置"}）
              </label>
              <input
                class="text-input mono"
                type="password"
                value={apiKey()}
                onInput={(e) => setApiKey(e.currentTarget.value)}
                placeholder="留空则保持当前密钥不变"
              />
            </div>

            <div class="check-row">
              <span>本地 NER 隐私引擎</span>
              <span class="mono">
                {studioState()?.nerStatus.engine === "onnx-local"
                  ? "AstrLink ONNX 本地就绪"
                  : "正则兜底引擎"}
              </span>
            </div>

            <Show when={testMessage()}>
              <div class="section-sub">{testMessage()}</div>
            </Show>

            <div style={{ display: "flex", "justify-content": "flex-end", gap: "8px", "margin-top": "6px" }}>
              <button class="btn" disabled={testing()} onClick={() => void handleTest()}>
                {testing() ? "测试中..." : "测试连通"}
              </button>
              <button class="btn btn-primary" disabled={saving()} onClick={() => void handleSave()}>
                {saving() ? "保存中..." : "保存配置"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Show>
  );
}
