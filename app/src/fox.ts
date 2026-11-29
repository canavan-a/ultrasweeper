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

export interface FoxSnapshot extends FoxLive {
  available: boolean;
  running: boolean;
  target: string;
  error: string | null;
  /** strongest address the name matched, for display only (they rotate) */
  address: string | null;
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
let target = '';
let error: string | null = null;
let address: string | null = null;
let sub: {remove(): void} | null = null;
let subStatus: {remove(): void} | null = null;

type Listener = () => void;
const listeners = new Set<Listener>();

function makeSnapshot(): FoxSnapshot {
  return {
    available: foxAvailable(),
    running,
    target,
    error,
    address,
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
    error = foxErrorText('scan-failed') + ` (code ${e.code})`;
    rebuild();
  }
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
}

export function useFox(): Fox {
  const snap = useSyncExternalStore(subscribeFox, getFoxSnapshot);
  return {...snap, start: startFox, stop: stopFox, clear: clearFox};
}

export type {Trend};
