// Fox hunt session: one picked device ("the fox"), the phone's own BLE
// radio (FoxRssiModule.kt), and a GPS trace of its signal strength. Like
// session.ts this is a module-level singleton so the hunt survives leaving
// the screen (Settings, the map); screens subscribe with useFox().
//
// This whole path never touches the nRF24 rig: the phone's radio is the
// calibrated receiver, and the fox hunt works on any side-loaded Android
// build with no scanner board attached.

import {useSyncExternalStore} from 'react';
import {NativeEventEmitter, NativeModules} from 'react-native';

import {ensureBlePermissions} from './gatt';
import {currentFix, startLocation} from './location';
import {FoxLive, FoxTrace, FoxTracker, Trend} from './foxtrack';

interface FoxNative {
  start(target: string): Promise<null>;
  stop(): Promise<null>;
  /** paired devices, readable without any scan: {address, name} */
  getBonded(): Promise<{address: string; name: string}[]>;
  /** live radio state behind the picker (see FoxRssiModule.getStats) */
  getStats(): Promise<FoxRadioStats>;
}

/** What the discovery radios are actually doing right now. */
export interface FoxRadioStats {
  appVersion: string;
  model: string;
  osRelease: string;
  bleScan: boolean;
  classic: boolean;
  bleResults: number;
  classicResults: number;
  /** ms since the BLE scan last produced anything; -1 = never yet */
  bleSilenceMs: number;
  scanFailCode: number;
}

export async function getFoxRadioStats(): Promise<FoxRadioStats | null> {
  if (!Native) return null;
  try {
    return await Native.getStats();
  } catch {
    return null;
  }
}

/**
 * Send one radio report to our own server (apkserve on the relay logs and
 * keeps it), so a bad picker on someone's phone can be read remotely instead
 * of described by them. Fire-and-forget; a GET keeps it CORS-simple.
 */
export function reportFoxDiag(stats: FoxRadioStats, seen: FoxSeenDevice[]): void {
  const q = new URLSearchParams({
    app: stats.appVersion,
    model: stats.model,
    os: stats.osRelease,
    ble: stats.bleScan ? '1' : '0',
    ads: String(stats.bleResults),
    silence: String(stats.bleSilenceMs),
    classic: stats.classic ? '1' : '0',
    cfound: String(stats.classicResults),
    fail: String(stats.scanFailCode),
    list: String(seen.length),
    names: seen.slice(0, 6).map(d => d.name || d.address).join('|').slice(0, 120),
  });
  fetch('https://apk.lunargen.net/fox-diag?' + q.toString(), {method: 'GET'})
    .then(r => r.text())
    .catch(() => {});
}

const Native = NativeModules.FoxRssi as FoxNative | undefined;

interface FoxSampleEvent {
  address: string;
  name: string;
  rssi: number;
  t: number;
}

interface FoxStatusEvent {
  event: string;
  code: number;
}

export interface FoxSeenDevice {
  name: string;
  address: string;
  rssi: number;
  t: number;
}

export interface FoxSnapshot extends FoxLive {
  available: boolean;
  running: boolean;
  /** discovery scan (phone radio, unfiltered) is running */
  discovering: boolean;
  target: string;
  error: string | null;
  /** strongest address the name matched, for display only (they rotate) */
  address: string | null;
  /** devices this phone's radio can currently hear, for the picker */
  seen: FoxSeenDevice[];
  points: {lat: number; lon: number; t: number; rssi: number}[];
}

export function foxAvailable(): boolean {
  return Native != null;
}

export function foxErrorText(code: string): string {
  switch (code) {
    case 'no-target':
      return 'pick a device first';
    case 'no-permission':
      return 'Nearby devices permission not granted';
    case 'no-bluetooth':
      return "this phone's Bluetooth is off";
    case 'scan-failed':
      return 'the phone could not keep a BLE scan running';
    default:
      return code;
  }
}

// ---------------------------------------------------------------- store

const EMIT_MS = 200; // samples can arrive per-advertisement; repaint at 5 Hz

let tracker = new FoxTracker();
let trace = new FoxTrace();
let running = false;
let discovering = false;
let target = '';
let error: string | null = null;
let address: string | null = null;
let sub: {remove(): void} | null = null;
let subStatus: {remove(): void} | null = null;
let subSeen: {remove(): void} | null = null;
// devices the phone's own radio hears, keyed by name when there is one
// (Flock-style beacons rotate addresses; the name is the identity), else MAC.
const seen = new Map<string, FoxSeenDevice>();

type Listener = () => void;
const listeners = new Set<Listener>();

function makeSnapshot(): FoxSnapshot {
  return {
    available: foxAvailable(),
    running,
    discovering,
    target,
    error,
    address,
    seen: [...seen.values()].sort((a, b) => b.t - a.t).slice(0, 60),
    ...tracker.live(),
    points: trace.points.slice(),
  };
}

let snapshot: FoxSnapshot = makeSnapshot();

function rebuild(): void {
  snapshot = makeSnapshot();
  listeners.forEach(l => l());
}

let emitTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRebuild(): void {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    rebuild();
  }, EMIT_MS);
}

function onSample(e: FoxSampleEvent): void {
  if (!running) return;
  tracker.add(e.rssi, e.t);
  address = e.address || address;
  // position the reading: the phone's own fix, same one the hunts use
  const smoothed = tracker.live(e.t).smoothed;
  trace.add(currentFix(e.t), smoothed ?? e.rssi, e.t);
  scheduleRebuild();
}

function onStatus(e: FoxStatusEvent): void {
  if (e.event === 'scan-failed') {
    running = false;
    discovering = false;
    error = foxErrorText('scan-failed') + ` (code ${e.code})`;
    rebuild();
  }
}

function onSeen(e: FoxSeenDevice): void {
  if (!discovering) return;
  const key = e.name || e.address;
  if (!key) return;
  const prev = seen.get(key);
  if (prev && prev.t >= e.t) return;
  seen.set(key, {name: e.name || prev?.name || '', address: e.address, rssi: e.rssi, t: e.t});
  if (seen.size > 200) {
    // drop the stalest half; a picker only needs what's around now
    const stale = [...seen.entries()].sort((a, b) => a[1].t - b[1].t).slice(0, 100);
    for (const [k] of stale) seen.delete(k);
  }
  scheduleRebuild();
}

/**
 * Discovery: an unfiltered scan on the phone's radio, feeding the device
 * picker. Shares the native single-scan with the hunt, so exactly one of
 * discovery/hunt is ever active.
 */
export async function startFoxDiscovery(): Promise<string | null> {
  if (!Native) return 'no-native-module';
  if (running) return null; // hunting already covers the radio
  if (!(await ensureBlePermissions())) return 'no-permission';
  stopDiscovery();
  // Subscribe and mark discovery BEFORE starting: the native side reports
  // paired devices synchronously inside start(), and a late subscriber
  // (or discovering=false) drops every one of them.
  discovering = true;
  const emitter = new NativeEventEmitter(NativeModules.FoxRssi);
  subSeen = emitter.addListener('FoxSeen', onSeen);
  try {
    await Native.start('');
  } catch (e) {
    const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as {code?: unknown}).code ?? '') : '';
    stopDiscovery();
    error = foxErrorText(code || 'start failed');
    rebuild();
    return code || 'start-failed';
  }
  error = null;
  // Ask for paired devices directly instead of trusting event timing: some
  // stacks won't run classic discovery beside the BLE scan, but paired
  // names/MACs need no radio at all.
  try {
    const bonded = await Native.getBonded();
    const now = Date.now();
    for (const d of bonded) {
      if (d && d.address) onSeen({name: d.name || '', address: d.address, rssi: -100, t: now});
    }
  } catch {
    // no bonded info; the scan halves still feed the picker
  }
  rebuild();
  return null;
}

export function stopDiscovery(): void {
  if (subSeen) subSeen.remove();
  subSeen = null;
  if (Native && discovering) Native.stop().catch(() => {});
  discovering = false;
  rebuild();
}

/**
 * Start tracking one device. The target is its advertised name ("FS-4FC6F")
 * or an exact MAC; names are what survive Flock-style address rotation.
 * Resolves to null on success, or an error code.
 */
export async function startFox(targetText: string): Promise<string | null> {
  if (!Native) return 'no-native-module';
  const t = targetText.trim();
  if (!t) return 'no-target';
  if (!(await ensureBlePermissions())) return 'no-permission';
  stopFox();
  stopDiscovery();
  tracker = new FoxTracker();
  trace = new FoxTrace();
  error = null;
  address = null;
  target = t;
  try {
    await Native.start(t);
  } catch (e) {
    const code = typeof e === 'object' && e !== null && 'code' in e ? String((e as {code?: unknown}).code ?? '') : '';
    error = foxErrorText(code || 'start failed');
    rebuild();
    return code || 'start-failed';
  }
  running = true;
  const emitter = new NativeEventEmitter(NativeModules.FoxRssi);
  sub = emitter.addListener('FoxSample', onSample);
  subStatus = emitter.addListener('FoxStatus', onStatus);
  // the trace needs fixes even when no hunt is running; location.ts
  // de-dupes providers, and leaving location on for the app is fine.
  startLocation().catch(() => {});
  rebuild();
  return null;
}

export function stopFox(): void {
  if (sub) sub.remove();
  if (subStatus) subStatus.remove();
  sub = null;
  subStatus = null;
  if (Native && running) Native.stop().catch(() => {});
  running = false;
  if (emitTimer) {
    clearTimeout(emitTimer);
    emitTimer = null;
  }
  rebuild();
}

/**
 * Drop the stored error so the picker's auto-discovery can try again —
 * a stale "Bluetooth is off"/declined-permission error must not disable
 * the self-starting list forever.
 */
export function clearFoxError(): void {
  if (error == null) return;
  error = null;
  rebuild();
}

/** Keep the radio as-is but drop the recorded path and numbers. */
export function clearFox(): void {
  tracker.reset();
  trace.reset();
  error = null;
  address = null;
  rebuild();
}

export function subscribeFox(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function getFoxSnapshot(): FoxSnapshot {
  return snapshot;
}

export interface Fox extends FoxSnapshot {
  start: typeof startFox;
  stop: typeof stopFox;
  clear: typeof clearFox;
  clearError: typeof clearFoxError;
  discover: typeof startFoxDiscovery;
  stopDiscovery: typeof stopDiscovery;
}

export function useFox(): Fox {
  const snap = useSyncExternalStore(subscribeFox, getFoxSnapshot);
  return {...snap, start: startFox, stop: stopFox, clear: clearFox, clearError: clearFoxError, discover: startFoxDiscovery, stopDiscovery};
}

export type {Trend};
