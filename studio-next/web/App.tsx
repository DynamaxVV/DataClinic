import { For, Match, Show, Switch, createSignal, onCleanup, onMount } from "solid-js";
import { ProgressOverlay } from "@web/components/ProgressOverlay";
import { SettingsModal } from "@web/components/SettingsModal";
import { Topbar } from "@web/components/Topbar";
import { activeTab, bootStore, busyAction, stageUploadedFiles, toasts } from "@web/state/store";
import { DeliveryView } from "@web/views/DeliveryView";
import { LauncherView } from "@web/views/LauncherView";
import { OverviewView } from "@web/views/OverviewView";
import { ReviewView } from "@web/views/ReviewView";

export default function App() {
  const [windowDragOver, setWindowDragOver] = createSignal(false);

  onMount(() => {
    const unsub = bootStore();
    let windowDragDepth = 0;

    const hasFiles = (e: DragEvent): boolean => {
      const types = e.dataTransfer?.types;
      return Boolean(types && Array.from(types).includes("Files"));
    };

    const onWindowDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      windowDragDepth += 1;
      setWindowDragOver(true);
    };

    const onWindowDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };

    const onWindowDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      windowDragDepth = Math.max(0, windowDragDepth - 1);
      if (windowDragDepth === 0) setWindowDragOver(false);
    };

    const onWindowDrop = (e: DragEvent) => {
      e.preventDefault();
      windowDragDepth = 0;
      setWindowDragOver(false);
      if (busyAction() !== null) return;
      const dt = e.dataTransfer;
      const files: File[] = [];
      if (dt?.files && dt.files.length > 0) {
        files.push(...Array.from(dt.files));
      } else if (dt?.items) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length > 0) void stageUploadedFiles(files);
    };

    window.addEventListener("dragenter", onWindowDragEnter);
    window.addEventListener("dragover", onWindowDragOver);
    window.addEventListener("dragleave", onWindowDragLeave);
    window.addEventListener("drop", onWindowDrop);

    onCleanup(() => {
      unsub();
      window.removeEventListener("dragenter", onWindowDragEnter);
      window.removeEventListener("dragover", onWindowDragOver);
      window.removeEventListener("dragleave", onWindowDragLeave);
      window.removeEventListener("drop", onWindowDrop);
    });
  });

  return (
    <div class="app-shell">
      <Topbar />

      <main class={`main-content ${activeTab() === "review" ? "full-bleed" : ""}`}>
        <Switch fallback={<LauncherView />}>
          <Match when={activeTab() === "launcher"}>
            <LauncherView />
          </Match>
          <Match when={activeTab() === "overview"}>
            <OverviewView />
          </Match>
          <Match when={activeTab() === "review"}>
            <ReviewView />
          </Match>
          <Match when={activeTab() === "delivery"}>
            <DeliveryView />
          </Match>
        </Switch>
      </main>

      <Show when={windowDragOver()}>
        <div class="global-drop-overlay" aria-hidden="true">
          <div class="global-drop-card">
            <div class="global-drop-title">松开鼠标即可加入待体检队列</div>
            <div class="global-drop-hint">支持一次拖入多张表（最多 11 张），统一提交跨表联合体检</div>
          </div>
        </div>
      </Show>

      <ProgressOverlay />
      <SettingsModal />

      <div class="toast-stack" aria-live="polite">
        <For each={toasts()}>
          {(t) => <div class={`toast-item ${t.kind}`}>{t.text}</div>}
        </For>
      </div>
    </div>
  );
}
