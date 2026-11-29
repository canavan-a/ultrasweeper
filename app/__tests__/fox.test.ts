// Fox hunt logic tests (src/foxtrack.ts): the dBm scale, smoothing, the
// warmer/colder trend, and the map trace builders.
import {
  FoxTracker,
  FoxTrace,
  SIGNAL_CEIL,
  SIGNAL_FLOOR,
  foxColor,
  signalFraction,
  signalWord,
  traceBounds,
  traceDots,
  traceGradient,
  trendWord,
} from '../src/foxtrack';

describe('signal scale', () => {
  it('clamps to 0..1 across the floor..ceil range', () => {
    expect(signalFraction(SIGNAL_FLOOR)).toBe(0);
    expect(signalFraction(SIGNAL_CEIL)).toBe(1);
    expect(signalFraction(SIGNAL_FLOOR - 20)).toBe(0);
    expect(signalFraction(SIGNAL_CEIL + 20)).toBe(1);
    expect(signalFraction((SIGNAL_FLOOR + SIGNAL_CEIL) / 2)).toBeCloseTo(0.5);
    expect(signalFraction(NaN)).toBe(0);
  });

  it('maps strength to one shared color', () => {
    expect(foxColor(SIGNAL_FLOOR)).toMatch(/^hsl\(210,/); // cold blue
    expect(foxColor(SIGNAL_CEIL)).toMatch(/^hsl\(0,/); // hot red
  });

  it('words the strength without pretending a distance', () => {
    expect(signalWord(null)).toBe('not heard yet');
    expect(signalWord(SIGNAL_CEIL)).toBe('right next to it');
    expect(signalWord(SIGNAL_FLOOR)).toBe('faint');
  });

  it('words the trend', () => {
    expect(trendWord('warmer')).toBe('getting warmer');
    expect(trendWord('unknown')).toBe('still listening…');
  });
});

describe('FoxTracker', () => {
  const T0 = 1_000_000;

  it('median-smooths spiky readings', () => {
    const tr = new FoxTracker();
    for (const r of [-90, -88, -70, -89, -91]) tr.add(r, T0);
    const live = tr.live(T0);
    expect(live.smoothed).toBe(-89); // not the -70 spike
    expect(live.best).toBe(-70);
    expect(live.heard).toBe(5);
  });

  it('falls back to the latest reading when the beacon just went quiet', () => {
    const tr = new FoxTracker();
    tr.add(-80, T0);
    const live = tr.live(T0 + 30_000);
    expect(live.smoothed).toBe(-80);
  });

  it('warmer: recent window clearly above the older one', () => {
    const tr = new FoxTracker();
    for (let i = 0; i < 6; i++) tr.add(-95, T0 + i * 800); // far past
    for (let i = 0; i < 6; i++) tr.add(-75, T0 + 10_000 + i * 800); // close now
    expect(tr.live(T0 + 15_000).trend).toBe('warmer');
  });

  it('colder, and small swings are steady', () => {
    const cold = new FoxTracker();
    for (let i = 0; i < 6; i++) cold.add(-70, T0 + i * 800);
    for (let i = 0; i < 6; i++) cold.add(-92, T0 + 10_000 + i * 800);
    expect(cold.live(T0 + 15_000).trend).toBe('colder');

    const flat = new FoxTracker();
    for (let i = 0; i < 12; i++) flat.add(-80, T0 + i * 1200);
    expect(flat.live(T0 + 13_200).trend).toBe('steady');
  });

  it('unknown trend while the stream is thin', () => {
    const tr = new FoxTracker();
    tr.add(-80, T0);
    tr.add(-70, T0 + 1000);
    expect(tr.live(T0 + 1000).trend).toBe('unknown');
  });

  it('drops samples older than the keep window', () => {
    const tr = new FoxTracker();
    tr.add(-60, T0);
    for (let i = 0; i < 4; i++) tr.add(-95, T0 + 70_000 + i * 500);
    expect(tr.live(T0 + 72_000).best).toBe(-95); // the old -60 is gone
  });

  it('reset clears everything', () => {
    const tr = new FoxTracker();
    tr.add(-70, T0);
    tr.reset();
    expect(tr.heard).toBe(0);
    expect(tr.live(T0).smoothed).toBeNull();
  });
});

describe('FoxTrace', () => {
  const A = {lat: 42.0, lon: -8.0};
  const B = {lat: 42.001, lon: -8.0}; // ~111 m north

  it('needs a fix and a real number', () => {
    const t = new FoxTrace();
    expect(t.add(null, -70, 1)).toBe(false);
    expect(t.add(A, NaN, 1)).toBe(false);
    expect(t.points.length).toBe(0);
  });

  it('steps along the walk', () => {
    const t = new FoxTrace();
    expect(t.add(A, -90, 1)).toBe(true);
    expect(t.add(B, -80, 2)).toBe(true);
    expect(t.points.length).toBe(2);
  });

  it('standing still updates the point instead of stacking dots', () => {
    const t = new FoxTrace();
    t.add(A, -90, 1);
    t.add({lat: A.lat + 0.000005, lon: A.lon}, -70, 2); // ~0.5 m
    expect(t.points.length).toBe(1);
    expect(t.points[0].rssi).toBe(-70);
  });

  it('reset clears the path', () => {
    const t = new FoxTrace();
    t.add(A, -90, 1);
    t.reset();
    expect(t.points.length).toBe(0);
  });
});

describe('geojson builders', () => {
  const points = [
    {lat: 42.0, lon: -8.0, t: 1, rssi: -100},
    {lat: 42.001, lon: -8.0, t: 2, rssi: -60},
  ];

  it('one gradient-colored segment per pair of points', () => {
    const fc = traceGradient(points);
    expect(fc.features.length).toBe(1);
    const f = fc.features[0];
    expect(f.geometry?.type).toBe('LineString');
    expect(f.properties?.color).toMatch(/^hsl\(/);
  });

  it('one dot per point', () => {
    expect(traceDots(points).features.length).toBe(2);
  });

  it('bounds cover the trace, or null with nothing to show', () => {
    const b = traceBounds(points, null)!;
    // [ne, sw]: ne = max lon/max lat
    expect(b[0]).toEqual([-8.0, 42.001]);
    expect(b[1]).toEqual([-8.0, 42.0]);
    expect(traceBounds([], null)).toBeNull();
    // a lone fix is enough to center the camera
    expect(traceBounds([], {lat: 42, lon: -8})).toEqual([[-8, 42], [-8, 42]]);
  });
});
