// Fox hunt: pick ONE device (the "fox"), then walk toward it using the
// phone's own BLE radio — the live dBm meter is the game, and the map
// paints the path you walked colored by signal strength, cold blue to hot
// red, so the gradient shows which way to go.
//
// Nothing here needs the nRF24 scanner board: the phone's radio is the
// calibrated receiver (the rig's PWR register is only an RPD bit). The
// session itself lives in fox.ts / foxtrack.ts and survives leaving this
// screen; the target is a name substring or exact MAC because the devices
// worth hunting (Flock beacons) rotate their addresses.
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Pressable, ScrollView, StyleSheet, Text, TextInput, View} from 'react-native';
import {
  Camera,
  CameraRef,
  CircleLayer,
  LineLayer,
  MapView,
  ShapeSource,
  UserLocation,
} from '@maplibre/maplibre-react-native';

import {useScanEngine} from '../engine';
import {FoxRadioStats, FoxSeenDevice, clearFoxError, foxAvailable, getFoxRadioStats, getFoxSnapshot, reportFoxDiag, stopDiscovery, useFox} from '../fox';
import {
  SIGNAL_CEIL,
  SIGNAL_FLOOR,
  foxColor,
  signalFraction,
  signalWord,
  traceBounds,
  traceDots,
  traceGradient,
  trendWord,
} from '../foxtrack';
import {locationStatus} from '../location';
import {Theme, useTheme} from '../theme';

const isDark = (t: Theme) => !(t.name === 'light' || t.name === 'sepia');

/** segments of the painted meter bar; each is one color of the ramp */
const METER_SEGMENTS = 24;
const METER_RAMP = Array.from({length: METER_SEGMENTS}, (_, i) =>
  foxColor(SIGNAL_FLOOR + ((i + 0.5) / METER_SEGMENTS) * (SIGNAL_CEIL - SIGNAL_FLOOR)),
);

export function FoxScreen(): React.JSX.Element {
  const theme = useTheme();
  const styles = makeStyles(theme);
  const dark = isDark(theme);
  const fox = useFox();
  const engine = useScanEngine();
  const camera = useRef<CameraRef>(null);

  const [manual, setManual] = useState(false);
  const [targetText, setTargetText] = useState('');
  const [following, setFollowing] = useState(true);

  // The picker is fed by the phone's OWN radio: whenever no hunt is running
  // an unfiltered discovery scan fills fox.seen, and the user taps a device
  // there. (The scanner board's names are a bonus source, but never needed.)
  // Re-entering the screen gets one fresh attempt at discovery even if a
  // stale error (Bluetooth was off, permission prompt dismissed) is stored:
  // without this, the list can never start populating on its own again.
  useEffect(() => {
    clearFoxError();
  }, []);

  useEffect(() => {
    if (!fox.running && !fox.discovering && !manual && !fox.error) fox.discover().catch(() => {});
  }, [fox, manual]);

  // Poll what the two discovery radios are really doing while the picker is
  // open; shown as a small status line so "the list is wrong" on any phone
  // becomes an observation instead of a guess.
  const [radio, setRadio] = useState<FoxRadioStats | null>(null);
  useEffect(() => {
    if (!fox.discovering) {
      setRadio(null);
      return;
    }
    let alive = true;
    const tick = () => {
      getFoxRadioStats()
        .then(s => {
          if (!alive || !s) return;
          setRadio(s);
          // remote diagnosis: the same numbers land in the apkserve log,
          // so a wrong list can be read from the server, not described.
          if (s.appVersion !== '?') reportFoxDiag(s, getFoxSnapshot().seen);
        })
        .catch(() => {});
    };
    tick();
    const iv = setInterval(tick, 2000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [fox.discovering]);

  // Leaving the screen: a hunt keeps running (module singleton), but an idle
  // discovery scan is only useful while the picker is on screen.
  useEffect(
    () => () => {
      if (!getFoxSnapshot().running) stopDiscovery();
    },
    [],
  );

  const pick = useCallback(
    (d: FoxSeenDevice) => {
      setFollowing(true);
      fox.start(d.name || d.address).catch(() => {});
    },
    [fox],
  );

  const onStart = useCallback(() => {
    setFollowing(true);
    fox.start(targetText).catch(() => {});
  }, [fox, targetText]);

  const onFit = useCallback(() => {
    const here = engine.fix;
    const bounds = traceBounds(fox.points, here);
    if (!bounds) return;
    setFollowing(false);
    camera.current?.fitBounds(bounds[0], bounds[1], 50, 400);
  }, [engine.fix, fox.points]);

  const shown = fox.smoothed ?? fox.latest;
  const frac = shown == null ? 0 : signalFraction(shown);

  const pathGeo = useMemo(() => traceGradient(fox.points), [fox.points]);
  const dotGeo = useMemo(() => traceDots(fox.points), [fox.points]);

  if (!foxAvailable()) {
    return (
      <View style={styles.empty}>
        <Text style={styles.emptyTitle}>Fox hunt needs the Android app</Text>
        <Text style={styles.muted}>The signal readings come from the phone's own BLE radio.</Text>
      </View>
    );
  }

  const loc = locationStatus();

  return (
    <View style={styles.root}>
      <View style={styles.panel}>
        {fox.running ? (
          <View style={styles.targetRow}>
            <Text style={styles.tracking} numberOfLines={1}>
              tracking {fox.target}
            </Text>
            <Pressable style={[styles.btn, styles.btnStop]} onPress={() => fox.stop()} accessibilityLabel="Stop fox hunt">
              <Text style={styles.btnStopText}>Stop</Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View style={styles.pickerHead}>
              <Text style={styles.section}>
                {manual ? 'manual target' : fox.discovering ? 'foxes this phone can hear…' : 'foxes this phone can hear'}
              </Text>
              <Pressable style={styles.linkBtn} onPress={() => setManual(m => !m)} hitSlop={6} accessibilityLabel="Toggle manual entry">
                <Text style={styles.link}>{manual ? 'pick from list' : 'name or MAC instead'}</Text>
              </Pressable>
            </View>

            {!manual && radio != null && (
              <Text style={styles.muted}>
                {radio.appVersion} · {radio.model} android {radio.osRelease}
                {'\nradio:'}
                {radio.bleScan
                  ? radio.bleSilenceMs < 0
                    ? ' ble scan up, no ads heard yet'
                    : ` ble ${radio.bleResults} ads, last ${Math.max(0, Math.round(radio.bleSilenceMs / 1000))}s ago`
                  : ' ble scan OFF'}
                {' · '}classic{' '}
                {radio.classic
                  ? `discovering${radio.classicResults ? ` (${radio.classicResults} found)` : ''}`
                  : `idle${radio.classicResults ? ` (${radio.classicResults} found)` : ''}`}
                {radio.scanFailCode ? ` · scan failed ${radio.scanFailCode}` : ''}
              </Text>
            )}

            {manual ? (
              <View style={styles.targetRow}>
                <TextInput
                  style={styles.input}
                  value={targetText}
                  onChangeText={setTargetText}
                  placeholder="fox name or MAC, e.g. FS-4FC6F"
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                <Pressable style={[styles.btn, styles.btnGo]} onPress={onStart} accessibilityLabel="Start fox hunt">
                  <Text style={styles.btnGoText}>Hunt</Text>
                </Pressable>
              </View>
            ) : fox.seen.length > 0 ? (
              <ScrollView style={styles.picker} keyboardShouldPersistTaps="handled">
                {fox.seen.map(d => (
                  <Pressable
                    key={`${d.name}|${d.address}`}
                    style={styles.deviceRow}
                    onPress={() => pick(d)}
                    accessibilityLabel={`Hunt ${d.name || d.address}`}>
                    <View style={[styles.deviceDot, {backgroundColor: foxColor(d.rssi)}]} />
                    <View style={styles.deviceTextArea}>
                      <Text style={styles.deviceName} numberOfLines={1}>
                        {d.name || '(no name)'}
                      </Text>
                      <Text style={styles.small}>{d.address}</Text>
                    </View>
                    <Text style={[styles.deviceRssi, {color: foxColor(d.rssi)}]}>{d.rssi} dBm</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : (
              <Text style={styles.muted}>
                {fox.error ?? 'listening for nearby BLE devices… hold the phone near the fox'}
              </Text>
            )}
          </>
        )}

        <View style={styles.meterBox} accessibilityLabel={`Signal ${shown ?? 'unknown'} dBm, ${signalWord(shown)}`}>
          <View style={styles.meter}>
            {METER_RAMP.map((c, i) => (
              <View key={i} style={[styles.meterSeg, {backgroundColor: c}]} />
            ))}
            <View style={[styles.meterNeedle, {left: `${Math.round(frac * 100)}%`}]} />
          </View>
          <View style={styles.meterLabels}>
            <Text style={styles.small}>cold {SIGNAL_FLOOR}</Text>
            <Text style={[styles.dbm, {color: shown == null ? theme.textMuted : foxColor(shown)}]}>
              {shown == null ? '—' : `${shown} dBm`}
            </Text>
            <Text style={styles.small}>hot {SIGNAL_CEIL}</Text>
          </View>
          <Text style={[styles.verdict, {color: shown == null ? theme.textMuted : foxColor(shown)}]}>
            {signalWord(shown)}
            {shown != null ? ` · ${trendWord(fox.trend)}` : ''}
          </Text>
        </View>

        <View style={styles.statusRow}>
          <Text style={styles.muted} numberOfLines={1}>
            {fox.running
              ? `tracking ${fox.target}${fox.address ? ` (${fox.address})` : ''} · heard ${fox.heard}${
                  fox.best != null ? ` · best ${fox.best} dBm` : ''
                }`
              : fox.target
                ? `last fox: ${fox.target} · ${fox.points.length} path points`
                : 'pick any device the phone can hear — no scanner board needed'}
          </Text>
        </View>
        {fox.error != null && <Text style={styles.error}>{fox.error}</Text>}
        {fox.running && loc !== 'ok' && (
          <Text style={styles.muted}>
            {loc === 'denied' ? 'location denied — the path map needs it' : 'waiting for GPS to draw the path…'}
          </Text>
        )}

        <View style={styles.btnRow}>
          <Pressable style={styles.btnSmall} onPress={() => fox.clear()} accessibilityLabel="Clear the recorded path">
            <Text style={styles.btnSmallText}>clear path</Text>
          </Pressable>
          <Pressable style={styles.btnSmall} onPress={onFit} accessibilityLabel="Fit map to the walked path">
            <Text style={styles.btnSmallText}>fit path</Text>
          </Pressable>
          <Pressable
            style={[styles.btnSmall, following && styles.btnSmallOn]}
            onPress={() => setFollowing(f => !f)}
            accessibilityLabel="Toggle follow-my-position">
            <Text style={[styles.btnSmallText, following && styles.btnSmallOnText]}>follow me</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.mapWrap}>
        <MapView
          style={styles.map}
          mapStyle={`https://tiles.openfreemap.org/styles/${dark ? 'dark' : 'positron'}`}
          logoEnabled={false}
          compassEnabled={false}
          attributionPosition={{bottom: 6, right: 6}}>
          <Camera
            ref={camera}
            defaultSettings={{zoomLevel: 16}}
            followUserLocation={following}
            followZoomLevel={17}
            minZoomLevel={4}
          />
          <ShapeSource id="fox-path" shape={pathGeo}>
            <LineLayer
              id="fox-path-line"
              style={{lineColor: ['get', 'color'], lineWidth: 5, lineOpacity: 0.9, lineCap: 'round', lineJoin: 'round'}}
            />
          </ShapeSource>
          <ShapeSource id="fox-dots" shape={dotGeo}>
            <CircleLayer
              id="fox-dots-c"
              style={{
                circleRadius: ['interpolate', ['linear'], ['zoom'], 13, 2, 17, 4.5],
                circleColor: ['get', 'color'],
                circleOpacity: 0.85,
              }}
            />
          </ShapeSource>
          <UserLocation renderMode="native" androidRenderMode="gps" />
        </MapView>
      </View>
    </View>
  );
}

function makeStyles(theme: Theme) {
  return StyleSheet.create({
    root: {flex: 1, backgroundColor: theme.bg},
    empty: {flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24},
    emptyTitle: {fontSize: 16, fontWeight: '700', color: theme.text, marginBottom: 6},
    muted: {fontSize: 12, color: theme.textMuted},
    small: {fontSize: 10, color: theme.textMuted},
    error: {fontSize: 12, color: theme.danger, paddingHorizontal: 12, paddingBottom: 4},

    panel: {padding: 12, gap: 8, borderBottomWidth: 1, borderBottomColor: theme.border},
    targetRow: {flexDirection: 'row', gap: 8, alignItems: 'center'},
    input: {
      flex: 1,
      minHeight: 40,
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 8,
      paddingHorizontal: 10,
      color: theme.text,
      backgroundColor: theme.surface,
      fontSize: 14,
    },
    btn: {minWidth: 68, minHeight: 40, borderRadius: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10},
    btnGo: {backgroundColor: theme.success},
    btnGoText: {color: '#fff', fontWeight: '700', fontSize: 14},
    btnStop: {backgroundColor: theme.danger},
    btnStopText: {color: '#fff', fontWeight: '700', fontSize: 14},

    tracking: {flex: 1, fontSize: 14, fontWeight: '700', color: theme.text},
    pickerHead: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between'},
    section: {fontSize: 12, fontWeight: '700', color: theme.textMuted, textTransform: 'uppercase', letterSpacing: 0.5},
    linkBtn: {paddingHorizontal: 4, paddingVertical: 2},
    link: {fontSize: 12, color: theme.danger},
    picker: {maxHeight: 190, flexGrow: 0, borderWidth: 1, borderColor: theme.border, borderRadius: 8, backgroundColor: theme.surface},
    deviceRow: {flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 10, paddingVertical: 8},
    deviceDot: {width: 10, height: 10, borderRadius: 5},
    deviceTextArea: {flex: 1, minWidth: 0},
    deviceName: {fontSize: 14, fontWeight: '600', color: theme.text},
    deviceRssi: {fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums']},

    meterBox: {gap: 2},
    meter: {flexDirection: 'row', height: 14, borderRadius: 7, overflow: 'hidden', position: 'relative'},
    meterSeg: {flex: 1},
    meterNeedle: {
      position: 'absolute',
      top: -2,
      bottom: -2,
      width: 4,
      marginLeft: -2,
      borderRadius: 2,
      backgroundColor: theme.text,
    },
    meterLabels: {flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center'},
    dbm: {fontSize: 22, fontWeight: '800', fontVariant: ['tabular-nums']},
    verdict: {fontSize: 13, fontWeight: '600'},

    statusRow: {flexDirection: 'row'},
    btnRow: {flexDirection: 'row', gap: 8},
    btnSmall: {
      borderWidth: 1,
      borderColor: theme.border,
      borderRadius: 6,
      paddingHorizontal: 10,
      paddingVertical: 6,
      backgroundColor: theme.surface,
    },
    btnSmallOn: {backgroundColor: theme.surfaceAlt, borderColor: theme.textMuted},
    btnSmallText: {fontSize: 12, color: theme.textMuted},
    btnSmallOnText: {color: theme.text},

    mapWrap: {flex: 1},
    map: {flex: 1},
  });
}
