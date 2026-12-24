/**
 * Single-row (28px) prerender pipeline diagnostic + three-state legend bar.
 * Mounted directly below <Toolbar /> only while the timeline's "Prerender view" is active.
 */
import { useMemo, useSyncExternalStore } from "react";
import { tr } from "../../i18n/index.ts";
import { useStore } from "../../store/project";
import {
  computeTimelinePrerenderSummary,
  getPrerenderSnapshot,
  subscribePrerenderView,
  type PipelineStage,
} from "./prerenderViewStore";

export function pipelineStageLabel(stage: PipelineStage): string {
  switch (stage) {
    case "waiting-probe":
      return tr("Waiting for card probe");
    case "paused":
      return tr("Paused (playing/scrubbing)");
    case "syncing":
      return tr("Syncing scene");
    case "pass1-sparse":
      return tr("Pass 1 · Sparse frames");
    case "pass2-dense":
      return tr("Pass 2 · Full-fps encoding");
    case "all-ready":
      return tr("All ready");
    case "all-live":
      return tr("No prerender needed (all live)");
  }
}

export function PrerenderStatusBar() {
  const project = useStore((s) => s.project);
  const pv = useSyncExternalStore(subscribePrerenderView, getPrerenderSnapshot);

  const summary = useMemo(
    () => computeTimelinePrerenderSummary(project, pv.plan, pv.readyIndex, pv.activeItems, pv.preload, pv.stats),
    [project, pv.version],
  );

  const dotClass = summary.hasActive
    ? "is-active"
    : summary.stage === "all-ready" || summary.stage === "all-live"
      ? "is-ready"
      : "is-wait";

  const pillClass = summary.hasActive || summary.stage === "pass1-sparse" || summary.stage === "pass2-dense"
    ? "is-active"
    : summary.stage === "all-ready" || summary.stage === "all-live"
      ? "is-ready"
      : "is-wait";

  const statParts: string[] = [];
  if (summary.totalSegments > 0) {
    let segText = tr("{0}/{1} segs ({2}%)", summary.denseSegments, summary.totalSegments, summary.percent ?? 0);
    if (summary.stage === "pass1-sparse" && summary.readySegments > summary.denseSegments) {
      segText += ` (${tr("sparse {0}/{1}", summary.readySegments, summary.totalSegments)})`;
    }
    statParts.push(segText);
  }
  if (summary.stats?.msPerFrame != null) {
    statParts.push(tr("{0}ms/frame", summary.stats.msPerFrame));
  }
  if (summary.stats?.encoder) {
    statParts.push(summary.stats.encoder);
  }

  return (
    <div className="pc-tl-pv-bar" data-pc="prerender-status-bar">
      <div className="pc-tl-pv-bar-left">
        <span className={`pc-tl-pv-dot ${dotClass}`} aria-hidden="true" />
        <span className="pc-tl-pv-bar-title">{tr("Prerender pipeline")}</span>
        <span className={`pc-tl-pv-stage ${pillClass}`} data-pc="prerender-stage" data-stage={summary.stage}>
          {pipelineStageLabel(summary.stage)}
        </span>
        {statParts.length > 0 && (
          <span className="pc-tl-pv-stats" data-i18n-data>
            {statParts.join(" · ")}
          </span>
        )}
      </div>

      <div className="pc-tl-pv-legend" aria-label={tr("Prerender view")}>
        <span className="pc-tl-pv-legend-item">
          <span className="pc-tl-pv-swatch is-solid" aria-hidden="true" />
          <span>{tr("Solid = loaded")}</span>
        </span>
        <span className="pc-tl-pv-legend-item">
          <span className="pc-tl-pv-swatch is-faint" aria-hidden="true" />
          <span>{tr("Faint = unloaded")}</span>
        </span>
        <span className="pc-tl-pv-legend-item">
          <span className="pc-tl-pv-swatch is-neon" aria-hidden="true" />
          <span>{tr("Neon green = rendering")}</span>
        </span>
      </div>
    </div>
  );
}
