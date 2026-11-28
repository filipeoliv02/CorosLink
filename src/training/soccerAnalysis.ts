/**
 * Match analysis for football (soccer) sessions, read from the 1 Hz GPS and
 * heart-rate samples the Training Hub detail already carries
 * (`activityStreams.ts`). COROS shows a match as a plain distance and time;
 * this turns the same samples into what a GPS tracking vest reports:
 *
 * - distance and time in speed bands (walk, jog, run, high speed, sprint);
 * - high-intensity efforts: spells at or above high-speed running;
 * - work rate (metres per minute) and how it held up between the halves;
 * - a position heatmap of where on the pitch the time was spent.
 *
 * Speed bands follow the thresholds common in football tracking research
 * (7, 14.4, 19.8 and 25.2 km/h). A wrist GPS is noisier than a vest, so speed
 * is smoothed over three seconds, implausible jumps are dropped and an effort
 * must last two seconds before it counts.
 *
 * Kept free of React and app imports so `scripts/test-soccer-analysis.mjs` can
 * load it under Node's strip-types.
 */
import type { ActivityStreams } from "./activityStreams";

/** COROS sport type for football (soccer). */
export const SOCCER_SPORT_TYPE = 1003;

export type SoccerSpeedBandKey = "walk" | "jog" | "run" | "highSpeed" | "sprint";

export interface SoccerSpeedBandDefinition {
  key: SoccerSpeedBandKey;
  /** Lower bound, km/h (inclusive). The band runs up to the next band's bound. */
  minKmh: number;
}

export const SOCCER_SPEED_BANDS: readonly SoccerSpeedBandDefinition[] = [
  { key: "walk", minKmh: 0 },
  { key: "jog", minKmh: 7 },
  { key: "run", minKmh: 14.4 },
  { key: "highSpeed", minKmh: 19.8 },
  { key: "sprint", minKmh: 25.2 }
];

/** High-speed running and above: what counts towards an effort. */
export const HIGH_INTENSITY_KMH = 19.8;
/** Shorter spells above the threshold are usually GPS noise on a wrist. */
export const MIN_EFFORT_SECONDS = 2;
/** Efforts separated by a dip this short are one effort. */
const EFFORT_MERGE_GAP_SECONDS = 2;
/** Faster than any footballer: a GPS jump, not a sample. */
const MAX_PLAUSIBLE_KMH = 40;
/** Half-width of the centred speed window, in samples (3 s at 1 Hz). */
const SPEED_WINDOW = 1;
/** A sample further than this from the last (moving time) is a gap, not one step. */
const MAX_STEP_SECONDS = 5;
/** Fewer GPS samples than this (five minutes) is not a match worth mapping. */
export const MIN_GPS_SAMPLES = 300;
/** A pause at least this long, near the middle, is taken as half-time. */
const HALF_TIME_MIN_PAUSE_SECONDS = 180;
/** Heatmap cells along the pitch's long axis. */
const HEATMAP_COLUMNS = 24;
/** Positions outside these percentiles (bench, walking off) are left out of the heatmap. */
const HEATMAP_TRIM = 0.02;
const EARTH_RADIUS_M = 6_371_000;

export interface SoccerSpeedBand {
  key: SoccerSpeedBandKey;
  minKmh: number;
  /** Upper bound, km/h, absent for the top band. */
  maxKmh?: number;
  seconds: number;
  meters: number;
}

export interface SoccerEffort {
  /** Moving seconds since the start when the effort began. */
  startSeconds: number;
  seconds: number;
  meters: number;
  peakKmh: number;
  /** True when the effort reached the sprint band. */
  sprint: boolean;
}

export interface SoccerHalf {
  seconds: number;
  meters: number;
  metersPerMinute: number;
  highSpeedMeters: number;
  efforts: number;
  avgHr?: number;
}

export interface SoccerHeatmap {
  columns: number;
  rows: number;
  /** Size of the mapped area, metres, along the long and short axes. */
  lengthMeters: number;
  widthMeters: number;
  /** Seconds per cell, row-major, smoothed, scaled so the busiest cell is 1. */
  cells: number[];
  /** Area of the cells the player spent time in, m². */
  coveredSquareMeters: number;
}

export interface SoccerAnalysis {
  seconds: number;
  meters: number;
  metersPerMinute: number;
  topSpeedKmh: number;
  highSpeedMeters: number;
  sprintMeters: number;
  bands: SoccerSpeedBand[];
  efforts: SoccerEffort[];
  sprintCount: number;
  halves: [SoccerHalf, SoccerHalf];
  /** "pause" when a half-time break was found in the recording, "time" when the match was split at its midpoint. */
  halvesSplitBy: "pause" | "time";
  heatmap: SoccerHeatmap | null;
}

/** Whether a session is football, by COROS sport type or, failing that, its sport name. */
export function isSoccerSport(sportType: number | undefined, sportName?: string): boolean {
  if (sportType === SOCCER_SPORT_TYPE) return true;
  return typeof sportName === "string" && /\b(soccer|football|futsal)\b/i.test(sportName);
}

/** Metres along the ground between two GPS fixes (equirectangular, fine over a pitch). */
function groundMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const x = (lon2 - lon1) * toRad * Math.cos(((lat1 + lat2) / 2) * toRad);
  const y = (lat2 - lat1) * toRad;
  return Math.hypot(x, y) * EARTH_RADIUS_M;
}

/**
 * Cumulative metres per sample. The watch's own distance is preferred (it is
 * already filtered); without it, GPS steps are summed, skipping fixes that
 * imply an impossible speed.
 */
function cumulativeMeters(streams: ActivityStreams): Float64Array {
  const { length, t, d, lat, lon } = streams;
  if (streams.hasDistance && length > 0 && d[length - 1]! > 0) return d;
  const out = new Float64Array(length);
  let lastIndex = -1;
  for (let index = 0; index < length; index += 1) {
    out[index] = index > 0 ? out[index - 1]! : 0;
    if (!Number.isFinite(lat[index]!) || !Number.isFinite(lon[index]!)) continue;
    if (lastIndex >= 0) {
      const step = groundMeters(lat[lastIndex]!, lon[lastIndex]!, lat[index]!, lon[index]!);
      const dt = t[index]! - t[lastIndex]!;
      if (dt > 0 && (step / dt) * 3.6 <= MAX_PLAUSIBLE_KMH) out[index] = out[index]! + step;
    }
    lastIndex = index;
  }
  return out;
}

/** Speed per sample, km/h, over a centred window; NaN where it can't be told or is implausible. */
export function smoothedSpeedKmh(t: Float64Array, meters: Float64Array): Float64Array {
  const length = t.length;
  const speed = new Float64Array(length);
  for (let index = 0; index < length; index += 1) {
    const from = Math.max(0, index - SPEED_WINDOW);
    const to = Math.min(length - 1, index + SPEED_WINDOW);
    const dt = t[to]! - t[from]!;
    if (!(dt > 0) || dt > MAX_STEP_SECONDS * (to - from)) {
      speed[index] = Number.NaN;
      continue;
    }
    const kmh = ((meters[to]! - meters[from]!) / dt) * 3.6;
    speed[index] = kmh >= 0 && kmh <= MAX_PLAUSIBLE_KMH ? kmh : Number.NaN;
  }
  return speed;
}

function bandIndex(kmh: number): number {
  let found = 0;
  for (let index = 0; index < SOCCER_SPEED_BANDS.length; index += 1) {
    if (kmh >= SOCCER_SPEED_BANDS[index]!.minKmh) found = index;
  }
  return found;
}

/** Spells at or above high-speed running, merged across short dips and kept when long enough. */
export function findEfforts(t: Float64Array, meters: Float64Array, speed: Float64Array): SoccerEffort[] {
  const spells: Array<{ start: number; end: number }> = [];
  let start = -1;
  for (let index = 0; index <= speed.length; index += 1) {
    const fast = index < speed.length && speed[index]! >= HIGH_INTENSITY_KMH;
    if (fast && start < 0) start = index;
    if (!fast && start >= 0) {
      const previous = spells[spells.length - 1];
      if (previous && t[start]! - t[previous.end]! <= EFFORT_MERGE_GAP_SECONDS) {
        previous.end = index - 1;
      } else {
        spells.push({ start, end: index - 1 });
      }
      start = -1;
    }
  }
  const efforts: SoccerEffort[] = [];
  for (const spell of spells) {
    // A spell of n samples at 1 Hz covers n seconds.
    const first = Math.max(0, spell.start - 1);
    const seconds = t[spell.end]! - t[first]!;
    if (seconds < MIN_EFFORT_SECONDS) continue;
    let peak = 0;
    for (let index = spell.start; index <= spell.end; index += 1) {
      if (speed[index]! > peak) peak = speed[index]!;
    }
    efforts.push({
      startSeconds: t[first]!,
      seconds,
      meters: Math.max(0, meters[spell.end]! - meters[first]!),
      peakKmh: peak,
      sprint: peak >= SOCCER_SPEED_BANDS[SOCCER_SPEED_BANDS.length - 1]!.minKmh
    });
  }
  return efforts;
}

/** Sample index where the second half starts, and how it was found. */
function halfTimeSplit(streams: ActivityStreams): { index: number; by: "pause" | "time" } {
  const { t, length } = streams;
  const total = t[length - 1]! - t[0]!;
  let best: { index: number; seconds: number } | undefined;
  for (const pause of streams.pauses) {
    const at = t[pause.index]! - t[0]!;
    if (pause.seconds < HALF_TIME_MIN_PAUSE_SECONDS || at < total * 0.25 || at > total * 0.75) continue;
    if (!best || pause.seconds > best.seconds) best = { index: pause.index, seconds: pause.seconds };
  }
  if (best) return { index: best.index, by: "pause" };
  const middle = t[0]! + total / 2;
  let index = 0;
  while (index < length - 1 && t[index]! < middle) index += 1;
  return { index, by: "time" };
}

function summarizeHalf(
  streams: ActivityStreams,
  meters: Float64Array,
  speed: Float64Array,
  efforts: SoccerEffort[],
  from: number,
  to: number
): SoccerHalf {
  const { t } = streams;
  let seconds = 0;
  let distance = 0;
  let highSpeed = 0;
  for (let index = Math.max(from, 1); index <= to; index += 1) {
    const dt = t[index]! - t[index - 1]!;
    if (!(dt > 0) || dt > MAX_STEP_SECONDS) continue;
    const step = Math.max(0, meters[index]! - meters[index - 1]!);
    seconds += dt;
    distance += step;
    if (speed[index]! >= HIGH_INTENSITY_KMH) highSpeed += step;
  }
  const hr = streams.channels.hr;
  let hrSum = 0;
  let hrCount = 0;
  if (hr) {
    for (let index = from; index <= to; index += 1) {
      if (Number.isFinite(hr[index]!)) {
        hrSum += hr[index]!;
        hrCount += 1;
      }
    }
  }
  const startT = t[from]!;
  const endT = t[to]!;
  return {
    seconds,
    meters: distance,
    metersPerMinute: seconds > 0 ? distance / (seconds / 60) : 0,
    highSpeedMeters: highSpeed,
    efforts: efforts.filter((effort) => effort.startSeconds >= startT && effort.startSeconds < endT).length,
    ...(hrCount > 0 ? { avgHr: hrSum / hrCount } : {})
  };
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return Number.NaN;
  const position = Math.min(sorted.length - 1, Math.max(0, Math.round(fraction * (sorted.length - 1))));
  return sorted[position]!;
}

/**
 * Time spent per cell of the played area. Positions are projected to metres
 * and rotated so the long axis of movement (the pitch's length, as a player
 * covers it) runs left to right; the outer percentiles are trimmed so a walk
 * to the bench doesn't stretch the map. Which end is which can't be told from
 * GPS alone, and teams change ends at half-time, so no goal is marked.
 */
export function buildHeatmap(streams: ActivityStreams): SoccerHeatmap | null {
  const { t, lat, lon, length } = streams;
  const xs: number[] = [];
  const ys: number[] = [];
  const weights: number[] = [];
  let latSum = 0;
  let lonSum = 0;
  let count = 0;
  for (let index = 0; index < length; index += 1) {
    if (Number.isFinite(lat[index]!) && Number.isFinite(lon[index]!)) {
      latSum += lat[index]!;
      lonSum += lon[index]!;
      count += 1;
    }
  }
  if (count < MIN_GPS_SAMPLES) return null;
  const lat0 = latSum / count;
  const lon0 = lonSum / count;
  const toRad = Math.PI / 180;
  const cosLat = Math.cos(lat0 * toRad);
  for (let index = 0; index < length; index += 1) {
    if (!Number.isFinite(lat[index]!) || !Number.isFinite(lon[index]!)) continue;
    const dt = index > 0 ? t[index]! - t[index - 1]! : 1;
    xs.push((lon[index]! - lon0) * toRad * cosLat * EARTH_RADIUS_M);
    ys.push((lat[index]! - lat0) * toRad * EARTH_RADIUS_M);
    weights.push(dt > 0 && dt <= MAX_STEP_SECONDS ? dt : 1);
  }

  // Principal axis of the positions: the direction the player moved most along.
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  let mx = 0;
  let my = 0;
  for (let index = 0; index < xs.length; index += 1) {
    mx += xs[index]!;
    my += ys[index]!;
  }
  mx /= xs.length;
  my /= xs.length;
  for (let index = 0; index < xs.length; index += 1) {
    const dx = xs[index]! - mx;
    const dy = ys[index]! - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const us: number[] = [];
  const vs: number[] = [];
  for (let index = 0; index < xs.length; index += 1) {
    const dx = xs[index]! - mx;
    const dy = ys[index]! - my;
    us.push(dx * cos + dy * sin);
    vs.push(-dx * sin + dy * cos);
  }

  const sortedU = [...us].sort((left, right) => left - right);
  const sortedV = [...vs].sort((left, right) => left - right);
  const uMin = percentile(sortedU, HEATMAP_TRIM);
  const uMax = percentile(sortedU, 1 - HEATMAP_TRIM);
  const vMin = percentile(sortedV, HEATMAP_TRIM);
  const vMax = percentile(sortedV, 1 - HEATMAP_TRIM);
  const lengthMeters = uMax - uMin;
  const widthMeters = vMax - vMin;
  if (!(lengthMeters >= 20) || !(widthMeters >= 8)) return null;

  const columns = HEATMAP_COLUMNS;
  const rows = Math.max(4, Math.min(HEATMAP_COLUMNS, Math.round((columns * widthMeters) / lengthMeters)));
  const raw = new Array<number>(columns * rows).fill(0);
  for (let index = 0; index < us.length; index += 1) {
    const u = us[index]!;
    const v = vs[index]!;
    if (u < uMin || u > uMax || v < vMin || v > vMax) continue;
    const column = Math.min(columns - 1, Math.floor(((u - uMin) / lengthMeters) * columns));
    const row = Math.min(rows - 1, Math.floor(((v - vMin) / widthMeters) * rows));
    const cell = row * columns + column;
    raw[cell] = raw[cell]! + weights[index]!;
  }

  const cellArea = (lengthMeters / columns) * (widthMeters / rows);
  const occupied = raw.filter((seconds) => seconds > 0).length;

  // A 3×3 weighted blur, so single-cell GPS jitter reads as an area.
  const kernel = [1, 2, 1, 2, 4, 2, 1, 2, 1];
  const smooth = new Array<number>(columns * rows).fill(0);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      let sum = 0;
      let weight = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const r = row + dy;
          const c = column + dx;
          if (r < 0 || r >= rows || c < 0 || c >= columns) continue;
          const k = kernel[(dy + 1) * 3 + (dx + 1)]!;
          sum += raw[r * columns + c]! * k;
          weight += k;
        }
      }
      smooth[row * columns + column] = weight > 0 ? sum / weight : 0;
    }
  }
  const peak = Math.max(...smooth);
  return {
    columns,
    rows,
    lengthMeters,
    widthMeters,
    cells: smooth.map((value) => (peak > 0 ? value / peak : 0)),
    coveredSquareMeters: occupied * cellArea
  };
}

/** The whole match analysis, or null when the session has too little GPS to read. */
export function analyzeSoccerMatch(streams: ActivityStreams | null | undefined): SoccerAnalysis | null {
  if (!streams || !streams.hasGps || streams.length < MIN_GPS_SAMPLES) return null;
  const { t, length } = streams;
  const meters = cumulativeMeters(streams);
  const speed = smoothedSpeedKmh(t, meters);

  const bands: SoccerSpeedBand[] = SOCCER_SPEED_BANDS.map((band, index) => ({
    key: band.key,
    minKmh: band.minKmh,
    ...(index < SOCCER_SPEED_BANDS.length - 1 ? { maxKmh: SOCCER_SPEED_BANDS[index + 1]!.minKmh } : {}),
    seconds: 0,
    meters: 0
  }));
  let seconds = 0;
  let total = 0;
  let topSpeed = 0;
  for (let index = 1; index < length; index += 1) {
    const dt = t[index]! - t[index - 1]!;
    if (!(dt > 0) || dt > MAX_STEP_SECONDS) continue;
    const step = Math.max(0, meters[index]! - meters[index - 1]!);
    seconds += dt;
    total += step;
    const kmh = speed[index]!;
    if (!Number.isFinite(kmh)) continue;
    const band = bands[bandIndex(kmh)]!;
    band.seconds += dt;
    band.meters += step;
    if (kmh > topSpeed) topSpeed = kmh;
  }
  if (seconds <= 0 || total <= 0) return null;

  const efforts = findEfforts(t, meters, speed);
  const split = halfTimeSplit(streams);
  const first = summarizeHalf(streams, meters, speed, efforts, 0, Math.max(0, split.index - 1));
  const second = summarizeHalf(streams, meters, speed, efforts, split.index, length - 1);
  const highSpeedMeters = bands
    .filter((band) => band.minKmh >= HIGH_INTENSITY_KMH)
    .reduce((sum, band) => sum + band.meters, 0);
  const sprintBand = bands[bands.length - 1]!;

  return {
    seconds,
    meters: total,
    metersPerMinute: total / (seconds / 60),
    topSpeedKmh: topSpeed,
    highSpeedMeters,
    sprintMeters: sprintBand.meters,
    bands,
    efforts,
    sprintCount: efforts.filter((effort) => effort.sprint).length,
    halves: [first, second],
    halvesSplitBy: split.by,
    heatmap: buildHeatmap(streams)
  };
}
