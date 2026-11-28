import { useMemo, useState, type CSSProperties } from "react";
import { Goal } from "lucide-react";
import { formatNumber, t, useLanguage } from "../../i18n/training";
import { useTheme } from "../../theme/ThemeProvider";
import { useUnitSystem } from "../../units/UnitSystemProvider";
import {
  formatSpeedValue,
  kmhToDisplaySpeed,
  metersToSwimDistance,
  speedUnit,
  swimDistanceUnit,
  type UnitSystem
} from "../../units/units";
import type { ActivityStreams } from "../activityStreams";
import { getIntensityZoneColors } from "../chartConfig";
import { formatDistanceMeters, formatDurationSeconds } from "../formatters";
import {
  analyzeSoccerMatch,
  type SoccerAnalysis,
  type SoccerHalf,
  type SoccerHeatmap,
  type SoccerSpeedBand,
  type SoccerSpeedBandKey
} from "../soccerAnalysis";
import "../activityChannels.css";
import "../soccerAnalysis.css";

/** English source text per band; translated with the "soccerBand" context so "Running" keeps its own wording. */
const BAND_LABELS: Record<SoccerSpeedBandKey, string> = {
  walk: "Walking",
  jog: "Jogging",
  run: "Running",
  highSpeed: "High-speed running",
  sprint: "Sprinting"
};

const TOP_EFFORTS = 5;
/** Heatmap drawing width in SVG units; the height follows the played area's shape. */
const MAP_WIDTH = 300;

/** Short distances (efforts, work rate) read in metres or yards, as on a pitch. */
function pitchDistance(meters: number, unitSystem: UnitSystem): string {
  return `${formatNumber(Math.round(metersToSwimDistance(meters, unitSystem)))} ${swimDistanceUnit(unitSystem)}`;
}

function workRate(metersPerMinute: number, unitSystem: UnitSystem): string {
  return `${formatNumber(Math.round(metersToSwimDistance(metersPerMinute, unitSystem)))} ${swimDistanceUnit(unitSystem)}/min`;
}

function bandRange(band: SoccerSpeedBand, unitSystem: UnitSystem): string {
  const value = (kmh: number) => formatNumber(kmhToDisplaySpeed(kmh, unitSystem), { maximumFractionDigits: 1 });
  const unit = speedUnit(unitSystem);
  if (band.minKmh <= 0 && band.maxKmh !== undefined) return `< ${value(band.maxKmh)} ${unit}`;
  if (band.maxKmh === undefined) return `≥ ${value(band.minKmh)} ${unit}`;
  return `${value(band.minKmh)}–${value(band.maxKmh)} ${unit}`;
}

function signedPercent(from: number, to: number): string {
  if (!(from > 0)) return "–";
  const change = Math.round(((to - from) / from) * 100);
  return `${change > 0 ? "+" : change < 0 ? "−" : "±"}${formatNumber(Math.abs(change))}%`;
}

interface SoccerMatchAnalysisProps {
  streams: ActivityStreams;
}

/**
 * Football match analysis from the watch's GPS: speed bands, high-intensity
 * efforts, the two halves side by side and where on the pitch the time went.
 * Renders nothing when the session has too little GPS to read.
 */
export function SoccerMatchAnalysis({ streams }: SoccerMatchAnalysisProps) {
  useLanguage();
  const analysis = useMemo(() => analyzeSoccerMatch(streams), [streams]);
  if (!analysis) return null;
  return <SoccerMatchAnalysisCard analysis={analysis} />;
}

function SoccerMatchAnalysisCard({ analysis }: { analysis: SoccerAnalysis }) {
  const { theme } = useTheme();
  const { unitSystem } = useUnitSystem();
  // The intensity ramp's easy-to-hard colours, skipping its grey first step.
  const colors = getIntensityZoneColors(theme).slice(1);
  const [activeBand, setActiveBand] = useState<number | null>(null);
  const totalSeconds = analysis.bands.reduce((sum, band) => sum + band.seconds, 0);
  const topEfforts = [...analysis.efforts].sort((left, right) => right.peakKmh - left.peakKmh).slice(0, TOP_EFFORTS);

  return (
    <section className="activity-detail-visual-panel activity-soccer">
      <div className="activity-detail-visual-heading">
        <h3>
          <Goal size={17} aria-hidden="true" />
          {t("Match analysis")}</h3>
      </div>

      <dl className="activity-effect-items activity-soccer-figures">
        <div>
          <dt>{t("Work rate")}</dt>
          <dd><strong>{workRate(analysis.metersPerMinute, unitSystem)}</strong></dd>
        </div>
        <div>
          <dt>{t("Top speed")}</dt>
          <dd><strong>{formatSpeedValue(analysis.topSpeedKmh, unitSystem)}</strong></dd>
        </div>
        <div>
          <dt>{t("High-speed distance")}</dt>
          <dd><strong>{pitchDistance(analysis.highSpeedMeters, unitSystem)}</strong></dd>
        </div>
        <div>
          <dt>{t("High-intensity efforts")}</dt>
          <dd><strong>{formatNumber(analysis.efforts.length)}</strong></dd>
        </div>
        <div>
          <dt>{t("Sprints")}</dt>
          <dd><strong>{formatNumber(analysis.sprintCount)}</strong></dd>
        </div>
      </dl>

      <div className="activity-soccer-block">
        <h4>{t("Speed bands")}</h4>
        <div className={`activity-zones-bar${activeBand !== null ? " has-active" : ""}`} aria-hidden="true">
          {analysis.bands.map((band, index) =>
            band.seconds > 0 ? (
              <span
                key={band.key}
                className={activeBand === index ? "is-active" : undefined}
                style={{ flexGrow: band.seconds, "--zone-color": colors[index] } as CSSProperties}
              />
            ) : null
          )}
        </div>
        <ul className="activity-soccer-bands">
          {analysis.bands.map((band, index) => (
            <li
              key={band.key}
              className={activeBand === index ? "is-active" : undefined}
              style={{ "--zone-color": colors[index] } as CSSProperties}
              onMouseEnter={() => setActiveBand(index)}
              onMouseLeave={() => setActiveBand(null)}
            >
              <span className="activity-soccer-band-name">
                <i aria-hidden="true" />
                {t(BAND_LABELS[band.key], undefined, "soccerBand")}
              </span>
              <span className="activity-soccer-band-range">{bandRange(band, unitSystem)}</span>
              <span className="activity-soccer-band-time">
                <strong>{formatDurationSeconds(band.seconds)}</strong>
                <small>{totalSeconds > 0 ? `${formatNumber(Math.round((band.seconds / totalSeconds) * 100))}%` : ""}</small>
              </span>
              <span className="activity-soccer-band-distance">{formatDistanceMeters(band.meters, unitSystem)}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="activity-soccer-columns">
        <HalvesTable analysis={analysis} unitSystem={unitSystem} />
        {analysis.heatmap ? <PitchHeatmap heatmap={analysis.heatmap} unitSystem={unitSystem} color={colors[4] ?? "#f2667a"} /> : null}
      </div>

      {topEfforts.length > 0 ? (
        <div className="activity-soccer-block">
          <h4>{t("Fastest efforts")}</h4>
          <table className="activity-soccer-table">
            <thead>
              <tr>
                <th scope="col">{t("Time")}</th>
                <th scope="col">{t("Peak speed")}</th>
                <th scope="col">{t("Distance")}</th>
              </tr>
            </thead>
            <tbody>
              {topEfforts.map((effort) => (
                <tr key={effort.startSeconds} className={effort.sprint ? "is-sprint" : undefined}>
                  <td>{formatDurationSeconds(effort.startSeconds)}</td>
                  <td>{formatSpeedValue(effort.peakKmh, unitSystem)}</td>
                  <td>{pitchDistance(effort.meters, unitSystem)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

function HalvesTable({ analysis, unitSystem }: { analysis: SoccerAnalysis; unitSystem: UnitSystem }) {
  const [first, second] = analysis.halves;
  const rows: Array<{ label: string; read: (half: SoccerHalf) => number | undefined; show: (value: number) => string }> = [
    { label: "Time", read: (half) => half.seconds, show: (value) => formatDurationSeconds(value) },
    { label: "Distance", read: (half) => half.meters, show: (value) => formatDistanceMeters(value, unitSystem) },
    { label: "Work rate", read: (half) => half.metersPerMinute, show: (value) => workRate(value, unitSystem) },
    { label: "High-speed distance", read: (half) => half.highSpeedMeters, show: (value) => pitchDistance(value, unitSystem) },
    { label: "Efforts", read: (half) => half.efforts, show: (value) => formatNumber(value) },
    { label: "Avg HR", read: (half) => half.avgHr, show: (value) => `${formatNumber(Math.round(value))} bpm` }
  ];
  return (
    <div className="activity-soccer-block">
      <h4>{t("Halves")}</h4>
      <table className="activity-soccer-table">
        <thead>
          <tr>
            <th scope="col" aria-hidden="true" />
            <th scope="col">{t("First half")}</th>
            <th scope="col">{t("Second half")}</th>
            <th scope="col">{t("Change")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const a = row.read(first);
            const b = row.read(second);
            if (a === undefined || b === undefined) return null;
            return (
              <tr key={row.label}>
                <th scope="row">{t(row.label)}</th>
                <td>{row.show(a)}</td>
                <td>{row.show(b)}</td>
                <td>{row.label === "Time" ? "" : signedPercent(a, b)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="activity-soccer-note">
        {analysis.halvesSplitBy === "pause"
          ? t("Split at the half-time break.")
          : t("No half-time break was recorded, so the match is split at its midpoint.")}
      </p>
    </div>
  );
}

function PitchHeatmap({ heatmap, unitSystem, color }: { heatmap: SoccerHeatmap; unitSystem: UnitSystem; color: string }) {
  const height = Math.max(60, Math.round((MAP_WIDTH * heatmap.widthMeters) / heatmap.lengthMeters));
  const cellWidth = MAP_WIDTH / heatmap.columns;
  const cellHeight = height / heatmap.rows;
  const unit = swimDistanceUnit(unitSystem);
  const size = (meters: number) => formatNumber(Math.round(metersToSwimDistance(meters, unitSystem)));
  const area = `${size(heatmap.lengthMeters)} × ${size(heatmap.widthMeters)} ${unit}`;
  const covered = metersToSwimDistance(Math.sqrt(heatmap.coveredSquareMeters), unitSystem) ** 2;
  return (
    <div className="activity-soccer-block">
      <h4>{t("Position heatmap")}</h4>
      <svg
        className="activity-soccer-pitch"
        viewBox={`0 0 ${MAP_WIDTH} ${height}`}
        role="img"
        aria-label={t("Where you spent your time on the pitch")}
      >
        <rect className="activity-soccer-pitch-bed" x="0" y="0" width={MAP_WIDTH} height={height} rx="4" />
        {heatmap.cells.map((value, index) => {
          if (value < 0.04) return null;
          const column = index % heatmap.columns;
          const row = Math.floor(index / heatmap.columns);
          return (
            <rect
              key={index}
              x={(column * cellWidth).toFixed(2)}
              y={(row * cellHeight).toFixed(2)}
              width={cellWidth.toFixed(2)}
              height={cellHeight.toFixed(2)}
              shapeRendering="crispEdges"
              fill={color}
              fillOpacity={Math.min(0.92, 0.12 + 0.8 * value).toFixed(2)}
            />
          );
        })}
        <rect className="activity-soccer-pitch-line" x="1" y="1" width={MAP_WIDTH - 2} height={height - 2} rx="3" />
        <line className="activity-soccer-pitch-line" x1={MAP_WIDTH / 2} x2={MAP_WIDTH / 2} y1="1" y2={height - 1} />
      </svg>
      <dl className="activity-soccer-map-facts">
        <div>
          <dt>{t("Area covered")}</dt>
          <dd>{`${formatNumber(Math.round(covered))} ${unit}²`}</dd>
        </div>
      </dl>
      <p className="activity-soccer-note">
        {t("{{area}} played, laid along your longest line of movement. GPS can't tell which end you attacked, and teams change ends at half-time.", { area })}
      </p>
    </div>
  );
}
