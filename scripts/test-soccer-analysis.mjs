import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const repoRoot = path.resolve(import.meta.dirname, "..");
const {
  analyzeSoccerMatch,
  buildHeatmap,
  findEfforts,
  isSoccerSport,
  smoothedSpeedKmh,
  HIGH_INTENSITY_KMH,
  MIN_GPS_SAMPLES,
  SOCCER_SPEED_BANDS
} = await import(`${pathToFileURL(path.join(repoRoot, "src", "training", "soccerAnalysis.ts")).href}?cacheBust=${Date.now()}`);

const EARTH_RADIUS_M = 6_371_000;
const ORIGIN = { lat: 41.2, lon: -8.6 };

/**
 * A 1 Hz match on moving time. `speeds` holds km/h per second. The player
 * runs back and forth along a pitch of `length` × `width` metres, rotated by
 * `angle` radians, so the map has a known long axis.
 */
function match(speeds, { length = 100, width = 60, angle = Math.PI / 6, pauses = [], hr } = {}) {
  const count = speeds.length;
  const t = new Float64Array(count);
  const d = new Float64Array(count);
  const lat = new Float64Array(count);
  const lon = new Float64Array(count);
  const hrChannel = new Float64Array(count);
  let travelled = 0;
  for (let index = 0; index < count; index += 1) {
    if (index > 0) travelled += speeds[index] / 3.6;
    t[index] = index;
    d[index] = travelled;
    const lap = travelled % (2 * length);
    const u = (lap <= length ? lap : 2 * length - lap) - length / 2;
    const v = (width / 2) * Math.sin(travelled / 137);
    const x = u * Math.cos(angle) - v * Math.sin(angle);
    const y = u * Math.sin(angle) + v * Math.cos(angle);
    lat[index] = ORIGIN.lat + (y / EARTH_RADIUS_M) * (180 / Math.PI);
    lon[index] = ORIGIN.lon + (x / (EARTH_RADIUS_M * Math.cos((ORIGIN.lat * Math.PI) / 180))) * (180 / Math.PI);
    hrChannel[index] = hr ? hr(index) : Number.NaN;
  }
  return {
    length: count,
    t,
    d,
    lat,
    lon,
    channels: hr ? { hr: hrChannel } : {},
    speedKind: "pace",
    hasDistance: true,
    hasGps: true,
    structured: false,
    laps: [],
    pauses,
    zones: {}
  };
}

function blocks(...parts) {
  return parts.flatMap(([seconds, kmh]) => new Array(seconds).fill(kmh));
}

// Sport detection: COROS's football code, or a sport name when the code is unknown.
assert.equal(isSoccerSport(1003), true);
assert.equal(isSoccerSport(100, "Run"), false);
assert.equal(isSoccerSport(undefined, "Soccer"), true);
assert.equal(isSoccerSport(9999, "Indoor Football"), true);
assert.equal(isSoccerSport(1005, "Tennis"), false);

// Bands: time and distance land in the band of each block's speed.
{
  const speeds = blocks([600, 5], [600, 10], [300, 16], [60, 22], [30, 27], [300, 5]);
  const analysis = analyzeSoccerMatch(match(speeds));
  assert.ok(analysis, "a match with GPS is analysed");
  const byKey = Object.fromEntries(analysis.bands.map((band) => [band.key, band]));
  assert.deepEqual(analysis.bands.map((band) => band.key), SOCCER_SPEED_BANDS.map((band) => band.key));
  // Each transition smears over the 3 s speed window.
  const near = (actual, expected, slack, label) =>
    assert.ok(Math.abs(actual - expected) <= slack, `${label}: ${actual} not within ${slack} of ${expected}`);
  near(byKey.walk.seconds, 899, 4, "walk seconds");
  near(byKey.jog.seconds, 600, 4, "jog seconds");
  near(byKey.run.seconds, 300, 4, "run seconds");
  near(byKey.highSpeed.seconds, 60, 4, "high-speed seconds");
  near(byKey.sprint.seconds, 30, 4, "sprint seconds");
  near(byKey.sprint.meters, (30 * 27) / 3.6, 25, "sprint metres");
  near(analysis.topSpeedKmh, 27, 0.01, "top speed");
  near(analysis.meters, analysis.bands.reduce((sum, band) => sum + band.meters, 0), 1, "bands add up to the distance");
  near(analysis.metersPerMinute, analysis.meters / (analysis.seconds / 60), 1e-9, "work rate");
  assert.equal(byKey.sprint.maxKmh, undefined, "the top band is open-ended");
  assert.equal(byKey.walk.maxKmh, 7);
  // The 60 s high-speed block runs straight into the sprint block: one effort, and a sprint.
  assert.equal(analysis.efforts.length, 1);
  assert.equal(analysis.sprintCount, 1);
  near(analysis.efforts[0].seconds, 90, 3, "effort length");
  near(analysis.efforts[0].peakKmh, 27, 0.01, "effort peak");
  near(analysis.highSpeedMeters, byKey.highSpeed.meters + byKey.sprint.meters, 1e-9, "high-speed metres");
}

// Efforts: a one-second GPS spike is not an effort; a dip of a second inside a run doesn't split it.
{
  const t = Float64Array.from({ length: 60 }, (_, index) => index);
  const steps = new Array(60).fill(1.4);
  steps[10] = 8.3; // one-second spike
  for (let index = 30; index < 34; index += 1) steps[index] = 7; // 25.2 km/h
  steps[34] = 4; // short dip
  for (let index = 35; index < 39; index += 1) steps[index] = 7;
  const meters = new Float64Array(60);
  for (let index = 1; index < 60; index += 1) meters[index] = meters[index - 1] + steps[index];
  const speed = smoothedSpeedKmh(t, meters);
  assert.ok(speed[10] < HIGH_INTENSITY_KMH, "a spike is smoothed below high speed");
  const efforts = findEfforts(t, meters, speed);
  assert.equal(efforts.length, 1, "the dip is merged into one effort");
  assert.ok(efforts[0].seconds >= 8, `effort covers both spells (${efforts[0].seconds} s)`);
}

// Implausible GPS jumps are dropped rather than becoming a 100 km/h sprint.
{
  const t = Float64Array.from({ length: 10 }, (_, index) => index);
  const meters = Float64Array.from({ length: 10 }, (_, index) => (index < 5 ? index * 2 : index * 2 + 200));
  const speed = smoothedSpeedKmh(t, meters);
  assert.ok(Number.isNaN(speed[5]), "a jump is not a speed");
  assert.deepEqual(findEfforts(t, meters, speed), []);
}

// Halves: a long pause near the middle is half-time; without one, the match splits at its midpoint.
{
  const speeds = blocks([1500, 8], [1500, 6]);
  const hr = (index) => (index < 1500 ? 150 : 160);
  const withBreak = analyzeSoccerMatch(match(speeds, { pauses: [{ index: 1500, seconds: 900 }], hr }));
  assert.equal(withBreak.halvesSplitBy, "pause");
  assert.ok(withBreak.halves[0].metersPerMinute > withBreak.halves[1].metersPerMinute, "the second half was slower");
  assert.equal(Math.round(withBreak.halves[0].avgHr), 150);
  assert.equal(Math.round(withBreak.halves[1].avgHr), 160);
  // A short drinks break or one at the very start is not half-time.
  const noBreak = analyzeSoccerMatch(match(speeds, { pauses: [{ index: 1500, seconds: 60 }, { index: 100, seconds: 900 }] }));
  assert.equal(noBreak.halvesSplitBy, "time");
  assert.ok(Math.abs(noBreak.halves[0].seconds - noBreak.halves[1].seconds) <= 2);
  assert.equal(noBreak.halves[0].avgHr, undefined, "no heart rate, no average");
}

// Heatmap: rotated to the long axis, normalised, and sized like the pitch that was played.
{
  const speeds = blocks([3000, 9]);
  const heatmap = buildHeatmap(match(speeds, { length: 100, width: 60, angle: Math.PI / 5 }));
  assert.ok(heatmap);
  assert.ok(heatmap.lengthMeters > heatmap.widthMeters, "long axis runs along the columns");
  assert.ok(heatmap.lengthMeters > 85 && heatmap.lengthMeters <= 101, `length ${heatmap.lengthMeters}`);
  assert.ok(heatmap.widthMeters > 45 && heatmap.widthMeters <= 61, `width ${heatmap.widthMeters}`);
  assert.equal(heatmap.cells.length, heatmap.columns * heatmap.rows);
  assert.ok(heatmap.rows < heatmap.columns);
  assert.equal(Math.max(...heatmap.cells), 1);
  assert.ok(heatmap.cells.every((value) => value >= 0 && value <= 1));
  assert.ok(heatmap.coveredSquareMeters > 0 && heatmap.coveredSquareMeters <= heatmap.lengthMeters * heatmap.widthMeters + 1);
}

// Not enough to read: no GPS, too short, or standing still in one spot.
{
  assert.equal(analyzeSoccerMatch(null), null);
  assert.equal(analyzeSoccerMatch(match(blocks([MIN_GPS_SAMPLES - 1, 8]))), null);
  const indoor = match(blocks([1200, 8]));
  indoor.hasGps = false;
  assert.equal(analyzeSoccerMatch(indoor), null);
  const still = match(blocks([1200, 0]));
  assert.equal(analyzeSoccerMatch(still), null, "no distance, nothing to analyse");
  assert.equal(buildHeatmap(still), null, "no area, no map");
}

// Without the watch's distance, GPS steps are summed instead.
{
  const streams = match(blocks([900, 12]));
  streams.hasDistance = false;
  streams.d = new Float64Array(streams.length);
  const analysis = analyzeSoccerMatch(streams);
  assert.ok(analysis);
  const expected = (899 * 12) / 3.6;
  assert.ok(Math.abs(analysis.meters - expected) / expected < 0.1, `GPS distance ${analysis.meters} vs ${expected}`);
}

console.log("soccer analysis tests passed");
