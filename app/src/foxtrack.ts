// Fox hunt (src/fox.ts, src/screens/FoxScreen.tsx) — the pure half: the
// dBm scale, the cold→hot colors, the smoothing that turns raw per-
// advertisement RSSI into a steady number, the warmer/colder trend, and the
// GPS trace that the map paints as a gradient. No React Native imports here
// on purpose: this is unit-tested in __tests__/fox.test.ts.

import {distanceM} from './geo';

// RSSI bounds. Below the floor a BLE advertisement is at the edge of
// hearing; above the ceiling you are next to the transmitter and extra dB
// mean nothing. The device's TX power is unknown, so these frame the
// usable range, they are not a distance formula.
export const SIGNAL_FLOOR = -105;
export const SIGNAL_CEIL = -30;

/** rssi → 0..1 position on the meter. */
export function signalFraction(rssi: number): number {
  if (!Number.isFinite(rssi)) return 0;
  return Math.min(1, Math.max(0, (rssi - SIGNAL_FLOOR) / (SIGNAL_CEIL - SIGNAL_FLOOR)));
}

/** 210 (cold blue) at the floor down to 0 (hot red) at the ceiling. */
export function signalHue(rssi: number): number {
  return 210 * (1 - signalFraction(rssi));
}

/** The one color for a strength, shared by meter, path and dots. */
export function foxColor(rssi: number): string {
  const hue = Math.round(signalHue(rssi));
  const light = 45 + Math.round(12 * signalFraction(rssi)); // hot reads brighter
  return `hsl(${hue}, 85%, ${light}%)`;
}

/** Plain words for the live number; never pretend to a distance. */
export function signalWord(rssi: number | null): string {
  if (rssi == null) return 'not heard yet';
  const f = signalFraction(rssi);
  if (f > 0.85) return 'right next to it';
  if (f > 0.65) return 'hot';
  if (f > 0.45) return 'warm';
  if (f > 0.25) return 'cool';
  if (f > 0.08) return 'cold';
  return 'faint';
}

export type Trend = 'warmer' | 'colder' | 'steady' | 'unknown';

export function trendWord(t: Trend): string {
  switch (t) {
    case 'warmer':
      return 'getting warmer';
    case 'colder':
      return 'getting colder';
    case 'steady':
      return 'holding steady';
    default:
      return 'still listening…';
  }
}

// ---------------------------------------------------------------- tracker

const KEEP_MS = 60_000; // samples older than this are dropped
const SMOOTH_MS = 3_000; // window behind the live number
const SMOOTH_WIDE_MS = 8_000; // fallback when the beacon is quiet
const BEST_MS = 15_000; // window behind the "best" number
const TREND_NEAR_MS = 5_000; // trend: now-5s..now vs now-15s..now-5s
const TREND_FAR_MS = 15_000;
const TREND_MIN_SAMPLES = 4;
const TREND_MIN_DB = 3; // less than this apart is 'steady'

export interface FoxLive {
  latest: number | null;
  /** median of the recent window: what the meter shows */
  smoothed: number | null;
  /** strongest reading in the last BEST_MS */
  best: number | null;
  trend: Trend;
  heard: number;
  lastT: number | null;
}

/**
 * Rolling stats over one device's RSSI stream. Individual packets swing
 * ±5–10 dB (orientation, body, multipath), so the shown number is a median
 * and the trend compares two windows' medians — the slope is the useful
 * part, the absolute dBm only frames the meter.
 */
export class FoxTracker {
  private samples: {t: number; rssi: number}[] = [];
  private latest: number | null = null;
  private lastT: number | null = null;
  heard = 0;

  add(rssi: number, t: number): void {
    if (!Number.isFinite(rssi)) return;
    this.samples.push({t, rssi});
    this.heard += 1;
    this.latest = rssi;
    this.lastT = t;
    const cut = t - KEEP_MS;
    if (this.samples.length > 2 && this.samples[0].t < cut) {
      this.samples = this.samples.filter(s => s.t >= cut);
    }
  }

  reset(): void {
    this.samples = [];
    this.latest = null;
    this.lastT = null;
    this.heard = 0;
  }

  /** upper bound for a window "to" offset; 0 means "up to and including now" */
  private upper(toMs: number, now: number): number {
    return toMs === 0 ? Infinity : now - toMs;
  }

  private median(fromMs: number, toMs: number, now: number): number | null {
    const hi = this.upper(toMs, now);
    const v = this.samples
      .filter(s => s.t >= now - fromMs && s.t <= hi)
      .map(s => s.rssi)
      .sort((a, b) => a - b);
    if (!v.length) return null;
    return v[Math.floor(v.length / 2)];
  }

  private count(fromMs: number, toMs: number, now: number): number {
    const hi = this.upper(toMs, now);
    return this.samples.filter(s => s.t >= now - fromMs && s.t <= hi).length;
  }

  live(now: number = Date.now()): FoxLive {
    const smoothed =
      this.median(SMOOTH_MS, 0, now) ??
      this.median(SMOOTH_WIDE_MS, 0, now) ??
      this.latest;
    const inBest = this.samples.filter(s => s.t >= now - BEST_MS).map(s => s.rssi);
    const best = inBest.length ? Math.max(...inBest) : null;
    let trend: Trend = 'unknown';
    if (
      this.count(TREND_NEAR_MS, 0, now) >= TREND_MIN_SAMPLES &&
      this.count(TREND_FAR_MS, TREND_NEAR_MS, now) >= TREND_MIN_SAMPLES
    ) {
      const near = this.median(TREND_NEAR_MS, 0, now)!;
      const far = this.median(TREND_FAR_MS, TREND_NEAR_MS, now)!;
      trend = near - far >= TREND_MIN_DB ? 'warmer' : far - near >= TREND_MIN_DB ? 'colder' : 'steady';
    }
    return {latest: this.latest, smoothed, best, trend, heard: this.heard, lastT: this.lastT};
  }
}

// ---------------------------------------------------------------- trace

export interface FoxPoint {
  lat: number;
  lon: number;
  t: number;
  /** the smoothed reading at this spot, not one raw packet */
  rssi: number;
}

const MIN_STEP_M = 1.5; // closer than this, the next point updates in place
const MAX_POINTS = 5000;

/**
 * The walked path: a point per position where the fox was heard, holding
 * the smoothed signal there. Stands still → one point whose rssi tracks
 * the meter instead of a stack of dots on the same spot.
 */
export class FoxTrace {
  points: FoxPoint[] = [];

  add(fix: {lat: number; lon: number} | null, rssi: number, t: number): boolean {
    if (!fix || !Number.isFinite(fix.lat) || !Number.isFinite(fix.lon) || !Number.isFinite(rssi)) return false;
    const last = this.points[this.points.length - 1];
    if (last && distanceM(last, fix) < MIN_STEP_M) {
      last.rssi = rssi;
      last.t = t;
      return false;
    }
    this.points.push({lat: fix.lat, lon: fix.lon, t, rssi});
    if (this.points.length > MAX_POINTS) this.points.shift();
    return true;
  }

  reset(): void {
    this.points = [];
  }
}

// ------------------------------------------------- geojson for the map

/**
 * The path as one feature per segment, each colored by its own strength —
 * a plain per-feature paint property works everywhere, while a style-level
 * line gradient would fight the map bindings.
 */
export function traceGradient(pts: FoxPoint[]): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    features.push({
      type: 'Feature',
      properties: {color: foxColor((a.rssi + b.rssi) / 2)},
      geometry: {type: 'LineString', coordinates: [[a.lon, a.lat], [b.lon, b.lat]]},
    });
  }
  return {type: 'FeatureCollection', features};
}

export function traceDots(pts: FoxPoint[]): GeoJSON.FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: pts.map(p => ({
      type: 'Feature',
      properties: {color: foxColor(p.rssi)},
      geometry: {type: 'Point', coordinates: [p.lon, p.lat]},
    })),
  };
}

/** Bounds of the trace + the current position, for the camera. */
export function traceBounds(
  pts: FoxPoint[],
  here: {lat: number; lon: number} | null,
): [[number, number], [number, number]] | null {
  let minLat = here ? here.lat : 90;
  let maxLat = here ? here.lat : -90;
  let minLon = here ? here.lon : 180;
  let maxLon = here ? here.lon : -180;
  let any = here != null;
  for (const p of pts) {
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
    any = true;
  }
  if (!any) return null;
  return [
    [maxLon, maxLat],
    [minLon, minLat],
  ];
}
