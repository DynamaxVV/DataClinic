import { For, Show } from "solid-js";
import type { ConservationCounts, HealthSummary } from "@shared/types";

export function HealthGauge(props: {
  health: HealthSummary | null;
  conservation: ConservationCounts;
}) {
  const score = () => Math.max(0, Math.min(100, props.health?.score ?? 0));
  const grade = () => props.health?.grade ?? "-";

  // Semi-circle arc length (r = 76)
  const radius = 76;
  const circumference = Math.PI * radius;
  const dashOffset = () => circumference * (1 - score() / 100);

  const strokeColor = () => {
    const s = score();
    if (s >= 85) return "var(--teal)";
    if (s >= 65) return "var(--amber)";
    return "var(--accent)";
  };

  return (
    <div class="overview-top">
      <div class="surface-panel gauge-wrap">
        <svg class="gauge-svg" viewBox="0 0 196 116" role="img" aria-label={`数据健康分 ${score()}`}>
          <path
            d="M 22 98 A 76 76 0 0 1 174 98"
            fill="none"
            stroke="var(--surface-2)"
            stroke-width="13"
            stroke-linecap="round"
          />
          <path
            d="M 22 98 A 76 76 0 0 1 174 98"
            fill="none"
            stroke={strokeColor()}
            stroke-width="13"
            stroke-linecap="round"
            stroke-dasharray={`${circumference}`}
            stroke-dashoffset={dashOffset()}
            style={{ transition: "stroke-dashoffset 320ms var(--ease)" }}
          />
          <text x="98" y="82" text-anchor="middle" class="gauge-score">
            {score().toFixed(1)}
          </text>
          <text x="98" y="104" text-anchor="middle" class="gauge-grade">
            健康等级 {grade()}
          </text>
        </svg>

        <Show when={props.health?.afterEstimate && props.health.afterEstimate.lift > 0}>
          <div class="gauge-lift tabular">
            治数后预计 {props.health!.afterEstimate!.score.toFixed(1)}（+{props.health!.afterEstimate!.lift.toFixed(1)}）
          </div>
        </Show>
        <Show
          when={
            props.health?.potentialAfterAllResolved &&
            props.health.potentialAfterAllResolved.score > (props.health.afterEstimate?.score ?? score())
          }
        >
          <div class="section-sub tabular" style={{ "margin-top": "4px" }}>
            全部裁决后可达 {props.health!.potentialAfterAllResolved!.score.toFixed(1)}
          </div>
        </Show>
      </div>

      <div class="surface-panel">
        <div class="section-header">
          <h2 class="section-title">四维质量体检与四元组行守恒</h2>
          <span class="section-sub tabular">
            原始 {props.conservation.raw} = 洁净 {props.conservation.clean} + 隔离 {props.conservation.quarantined} + 去重{" "}
            {props.conservation.deduplicated}
          </span>
        </div>

        <div class="dim-list">
          <For each={props.health?.dimensions ?? []}>
            {(dim) => (
              <div class="dim-row">
                <div class="dim-head">
                  <span>{dim.label}</span>
                  <span class="mono">{dim.score.toFixed(1)}</span>
                </div>
                <div class="dim-bar-track">
                  <div
                    class="dim-bar-fill"
                    style={{
                      width: `${Math.max(0, Math.min(100, dim.score))}%`,
                      background:
                        dim.score >= 85
                          ? "var(--teal)"
                          : dim.score >= 65
                            ? "var(--amber)"
                            : "var(--accent)",
                    }}
                  />
                </div>
              </div>
            )}
          </For>
        </div>

        <div class="conservation-grid">
          <div class="stat-cell">
            <span class="stat-label">原始快照行数</span>
            <span class="stat-value">{props.conservation.raw.toLocaleString()}</span>
          </div>
          <div class="stat-cell">
            <span class="stat-label">洁净视图行数</span>
            <span class="stat-value teal">{props.conservation.clean.toLocaleString()}</span>
          </div>
          <div class="stat-cell">
            <span class="stat-label">冲突隔离行数</span>
            <span class="stat-value danger">{props.conservation.quarantined.toLocaleString()}</span>
          </div>
          <div class="stat-cell">
            <span class="stat-label">精确去重行数</span>
            <span class="stat-value amber">{props.conservation.deduplicated.toLocaleString()}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
