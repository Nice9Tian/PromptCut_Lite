/**
 * Toolbar row at the top of the timeline (color diagnosis and fix v2, full screen).
 * Row height segments (small / medium / large, the selected cell filled with the accent color) · monospace
 * small text "Row height 44px" ·
 * on the right: Prerender view toggle (hidden in cloud online browser mode) + "Zoom" slider (log scale, 10–1000 px/s).
 */
import { useMemo, useSyncExternalStore } from "react";
import { useTimelineContext } from "./TimelineContext";
import { type RowSize, ROW_SIZE_H } from "./utils";
import { tr } from "../../i18n/index.ts";
import { useStore } from "../../store/project";
import {
  computeTimelinePrerenderSummary,
  getPrerenderSnapshot,
  subscribePrerenderView,
} from "./prerenderViewStore";

const ZOOM_MIN = 10;
const ZOOM_MAX = 1000;
/** Slider 0–100 ↔ px/s log mapping: zoom is perceived proportionally, and a linear slider would feel tight at the start and loose at the end */
const toSlider = (pxPerSec: number) =>
  Math.round((Math.log(pxPerSec / ZOOM_MIN) / Math.log(ZOOM_MAX / ZOOM_MIN)) * 100);
const fromSlider = (v: number) => ZOOM_MIN * Math.pow(ZOOM_MAX / ZOOM_MIN, v / 100);

function PrerenderViewButton() {
  const { prerenderView, setPrerenderView } = useTimelineContext();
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

  const badgeText = summary.percent !== null ? `${summary.percent}%` : "—";

  return (
    <button
      type="button"
      className={`pc-tl-pv-btn${prerenderView ? " is-on" : ""}`}
      data-pc="prerender-view-toggle"
      aria-pressed={prerenderView}
      title={tr("Toggle timeline prerender visualization")}
      onClick={() => setPrerenderView(!prerenderView)}
    >
      <span className={`pc-tl-pv-dot ${dotClass}`} aria-hidden="true" />
      <span className="pc-tl-pv-label">{tr("Prerender view")}</span>
      <span className="pc-tl-pv-pct">{badgeText}</span>
    </button>
  );
}

export function Toolbar() {
  const { rowSize, setRowSize, pxPerSec, setPxPerSec } = useTimelineContext();
  const hidePrerenderToggle = false;

  const options: { label: string; value: RowSize }[] = [
    { label: tr("Small"), value: "small" },
    { label: tr("Medium"), value: "medium" },
    { label: tr("Large"), value: "large" },
  ];
  const zoom = Math.max(0, Math.min(100, toSlider(pxPerSec)));

  return (
    <div className="pc-tl-bar" data-pc="timeline-toolbar">
      <div className="pc-tl-seg" role="group" aria-label={tr("Row height")}>
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={rowSize === opt.value ? "is-on" : ""}
            aria-pressed={rowSize === opt.value}
            onClick={() => setRowSize(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
      <span className="pc-tl-meta">{tr("Row height {0}px", ROW_SIZE_H[rowSize])}</span>

      <div className="pc-tl-right">
        {!hidePrerenderToggle && <PrerenderViewButton />}
        <div className="pc-tl-zoom">
          <span className="pc-tl-meta">{tr("Zoom")}</span>
          <div className="pc-tl-zoom-track" style={{ position: "relative" }}>
            <div className="pc-tl-zoom-fill" style={{ right: `${100 - zoom}%` }} />
            <div className="pc-tl-zoom-knob" style={{ left: `${zoom}%` }} />
            <input
              type="range"
              min={0}
              max={100}
              value={zoom}
              onChange={(e) => setPxPerSec(fromSlider(Number(e.target.value)))}
              aria-label={tr("Timeline zoom")}
              title={tr("Timeline zoom (Ctrl + scroll wheel also works)")}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
