// node test/unit.test.js
const assert = require('assert');
const F = require('../finder.js');
const S = require('./scene.js');

let pass = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('ok  ', name); } catch (e) { console.log('FAIL', name, '\n', e.message); process.exitCode = 1; } };

t('mercator round trip', () => {
  const z = 17, x = F.lon2x(24.7, z), y = F.lat2y(59.4, z);
  assert(Math.abs(F.x2lon(x, z) - 24.7) < 1e-9 && Math.abs(F.y2lat(y, z) - 59.4) < 1e-9);
  assert(Math.abs(F.metersPerPx(59.4, 17) - 0.6075) < 0.01);
});

t('distance transform matches brute force', () => {
  const w = 23, h = 17, m = new Uint8Array(w * h);
  [[3, 4], [20, 2], [11, 15]].forEach(([x, y]) => m[y * w + x] = 1);
  const d = F.distanceTo(m, w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const b = Math.min(...[[3, 4], [20, 2], [11, 15]].map(([a, c]) => Math.hypot(x - a, y - c)));
    assert(Math.abs(d[y * w + x] - b) < 1e-5);
  }
});

t('opening removes thin strip, keeps big block', () => {
  const w = 60, h = 40, m = new Uint8Array(w * h);
  for (let y = 5; y < 30; y++) for (let x = 5; x < 30; x++) m[y * w + x] = 1; // 25x25 block
  for (let y = 18; y < 21; y++) for (let x = 30; x < 58; x++) m[y * w + x] = 1; // 3px strip attached
  const o = F.opening(m, w, h, 4);
  assert.equal(o[17 * w + 17], 1); assert.equal(o[19 * w + 45], 0);
  const cc = F.components(o, w, h); assert.equal(cc.comps.length, 1);
});

t('closing fills car-sized holes', () => {
  const w = 30, h = 30, m = new Uint8Array(w * h).fill(1);
  for (let y = 10; y < 13; y++) for (let x = 10; x < 12; x++) m[y * w + x] = 0;
  const c = F.closing(m, w, h, 2); assert.equal(c[11 * w + 10], 1);
});

t('polygon fill area', () => {
  const w = 50, h = 50, o = new Uint8Array(w * h);
  F.fillPolygon([[[10, 10], [30, 10], [30, 20], [10, 20]]], w, h, o, 1);
  assert.equal(o.reduce((a, b) => a + b, 0), 200);
});

t('outline of rectangle simplifies to 4 corners', () => {
  const w = 20, h = 20, m = new Uint8Array(w * h);
  for (let y = 3; y < 9; y++) for (let x = 4; x < 15; x++) m[y * w + x] = 1;
  const cc = F.components(m, w, h), ring = F.traceOutline(cc.labels, w, h, 1, cc.comps[0]);
  assert(ring.length >= 4 && ring.length <= 5, 'got ' + ring.length);
});

t('relation rings are joined', () => {
  const osm = F.parseOsm({ elements: [{ type: 'relation', id: 1, tags: { amenity: 'parking' }, members: [
    { type: 'way', geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }] },
    { type: 'way', geometry: [{ lat: 1, lon: 1 }, { lat: 0, lon: 1 }] },
    { type: 'way', geometry: [{ lat: 1, lon: 1 }, { lat: 0, lon: 0 }] }] }] });
  assert.equal(osm.parking.length, 1); assert.equal(osm.parking[0].rings[0].length, 4);
});

t('underground parking is treated as obstacle, not candidate', () => {
  const osm = F.parseOsm({ elements: [{ type: 'way', id: 1, tags: { amenity: 'parking', parking: 'underground' },
    geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }, { lat: 1, lon: 1 }, { lat: 0, lon: 0 }] }] });
  assert.equal(osm.parking.length, 0); assert.equal(osm.buildings.length, 1);
});

t('airport aprons are off-limits', () => {
  const osm = F.parseOsm({ elements: [{ type: 'way', id: 1, tags: { aeroway: 'apron' },
    geometry: [{ lat: 0, lon: 0 }, { lat: 0, lon: 1 }, { lat: 1, lon: 1 }, { lat: 0, lon: 0 }] }] });
  assert.equal(osm.forbidden.length, 1); assert.equal(osm.parking.length, 0);
});

t('coastline fills the sea side only (sea is right of the way direction)', () => {
  const w = 40, h = 30, out = new Uint8Array(w * h);
  F.seaMask([[[-5, 15], [45, 15]]], w, h, out); // heading east: right-hand side is south (larger y)
  assert.equal(out[25 * w + 20], 1, 'south is sea'); assert.equal(out[5 * w + 20], 0, 'north is land');
});

t('white balance neutralises a colour cast', () => {
  const W = 8, H = 8, rgba = new Uint8ClampedArray(W * H * 4), ref = new Uint8Array(16).fill(1);
  for (let k = 0; k < W * H; k++) { rgba[k * 4] = 132; rgba[k * 4 + 1] = 133; rgba[k * 4 + 2] = 116; rgba[k * 4 + 3] = 255; }
  // fewer than 500 reference pixels -> grey-world fallback; still too few -> identity
  assert.deepEqual(Array.from(F.estimateWhiteBalance(rgba, W, H, 2, ref)), [1, 1, 1]);
  // with a neighbouring part's balance available, that is used instead
  assert.deepEqual(Array.from(F.estimateWhiteBalance(rgba, W, H, 2, ref, [1.1, 1, 0.9])), [1.1, 1, 0.9]);
  const W2 = 64, H2 = 64, big = new Uint8ClampedArray(W2 * H2 * 4);
  for (let k = 0; k < W2 * H2; k++) { big[k * 4] = 132; big[k * 4 + 1] = 133; big[k * 4 + 2] = 116; big[k * 4 + 3] = 255; }
  const g = F.estimateWhiteBalance(big, W2, H2, 2, new Uint8Array(32 * 32).fill(1));
  assert(Math.abs(132 * g[0] - 116 * g[2]) < 1, 'balanced ' + g);
});

// ---- synthetic scene end-to-end through analyze() ----
function runScene(z, minArea, minWidth, extra) {
  const g = F.planGrid(S.BBOX, z, 2), rgba = S.renderGrid(g);
  const osm = F.parseOsm(S.osmJson());
  return F.analyze(Object.assign({ rgba, grid: g, osm, minArea, minWidth, params: {} }, extra || {}));
}
const near = (r, box) => {
  const [lat, lon] = r.center, c = S.CENTER;
  const x = (lon - c[1]) * 111320 * Math.cos(c[0] * Math.PI / 180), y = (lat - c[0]) * 111320;
  return x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
};

for (const z of [17, 18]) {
  t(`scene z${z}: finds lot A (imagery+osm), lot B (imagery), osm-only lot; rejects road, roof, small`, () => {
    const t0 = Date.now(), out = runScene(z, 1000, 25), R = out.results;
    console.log(`      ${R.length} results in ${Date.now() - t0} ms:`, R.map(r => `${r.source} ${r.area}m² w${r.clearWidth}`).join(' | '));
    const a = R.find(r => near(r, S.FEATURES.lotA)), b = R.find(r => near(r, S.FEATURES.lotB)), o = R.find(r => near(r, S.FEATURES.osmOnly));
    assert(a && a.source === 'imagery+osm', 'lot A'); assert(Math.abs(a.area - 9600) < 1500, 'lot A area ' + a.area);
    assert(a.clearWidth >= 72 && a.clearWidth <= 84, 'lot A width ' + a.clearWidth);
    assert(b && b.source === 'imagery', 'lot B'); assert(Math.abs(b.area - 3500) < 700, 'lot B area ' + b.area);
    assert(o && o.source === 'osm', 'osm-only lot');
    assert(!R.some(r => near(r, S.FEATURES.roof)), 'roof should be excluded');
    assert(!R.some(r => near(r, S.FEATURES.small)), 'small lot should be filtered');
    assert.equal(R.length, 3, 'exactly 3 results');
    assert.equal(R[0].source, 'imagery+osm');
  });
}

t('min width larger than lot B removes it', () => {
  const R = runScene(17, 1000, 60).results;
  assert(!R.some(r => near(r, S.FEATURES.lotB))); assert(R.some(r => near(r, S.FEATURES.lotA)));
});

t('min area larger than everything -> no results', () => {
  assert.equal(runScene(17, 20000, 20).results.length, 0);
});

t('road kept out even without OSM roads (8 m road < 25 m width)', () => {
  const g = F.planGrid(S.BBOX, 17, 2), rgba = S.renderGrid(g);
  const R = F.analyze({ rgba, grid: g, osm: null, minArea: 1000, minWidth: 25, params: { excludeRoads: false } }).results;
  assert(!R.some(r => Math.abs((r.center[0] - S.CENTER[0]) * 111320 + 10) < 6 && !near(r, S.FEATURES.lotA)));
});

t('geojson export', () => {
  const gj = F.toGeoJSON(runScene(17, 1000, 25).results);
  assert.equal(gj.features.length, 6);
  const ring = gj.features[0].geometry.coordinates[0];
  assert.deepEqual(ring[0], ring[ring.length - 1]);
});

t('big area is split into parts that cover it exactly once', () => {
  const b = { s: 59.38, w: 24.6, n: 59.48, e: 24.9 }, z = 17, parts = F.planChunks(b, z, 16, 1);
  assert(parts.length > 20 && parts.every(p => p.tiles <= 256));
  // every point of the area lies in exactly one core, and every core lies inside its fetched area
  for (let k = 0; k < 400; k++) {
    const pt = [b.s + (b.n - b.s) * ((k * 37 % 400) + 0.5) / 400, b.w + (b.e - b.w) * ((k * 91 % 400) + 0.5) / 400];
    assert.equal(parts.filter(p => pt[0] >= p.core.s && pt[0] < p.core.n && pt[1] >= p.core.w && pt[1] < p.core.e).length, 1);
  }
  for (const p of parts) assert(p.bbox.s < p.core.s && p.bbox.n > p.core.n && p.bbox.w < p.core.w && p.bbox.e > p.core.e);
  // parts go from the middle outwards
  assert(parts[0].d <= parts[parts.length - 1].d);
  // a small area stays one part, exactly as drawn
  const one = F.planChunks(S.BBOX, 17, 16, 1);
  assert.equal(one.length, 1); assert.deepEqual(one[0].bbox, S.BBOX);
});

t('bit packing round trip', () => {
  const m = new Uint8Array(1001); for (let q = 0; q < m.length; q++) m[q] = (q * 7919) % 3 === 0 ? 1 : 0;
  assert.deepEqual(Array.from(F.unpackBits(F.packBits(m))), Array.from(m));
});

t('re-filtering from the kept classification gives the same results', () => {
  const first = runScene(17, 1000, 25);
  const pre = { paved: F.unpackBits(F.packBits(first.masks.paved)), nodata: first.masks.nodata, wb: first.wb };
  const g = F.planGrid(S.BBOX, 17, 2), osm = F.parseOsm(S.osmJson());
  for (const [a, w] of [[1000, 25], [1000, 60]]) {
    const direct = runScene(17, a, w).results, again = F.analyze({ grid: g, osm, pre, minArea: a, minWidth: w, params: {} }).results;
    assert.deepEqual(again.map(r => [r.source, r.area, r.clearWidth]), direct.map(r => [r.source, r.area, r.clearWidth]));
  }
});

t('scene searched in 16 small parts finds the same 3 areas once each', () => {
  const parts = F.planChunks(S.BBOX, 17, 3, 1); // 1-tile cores: forces the scene across part edges
  assert(parts.length >= 4, 'parts ' + parts.length);
  const osmAll = S.osmJson();
  let wbFallback = null, best = 0; // as the app does: parts with too little known pavement borrow a balance
  const done = parts.map(p => {
    const g = F.planGrid(p.bbox, 17, 2);
    const out = F.analyze({ rgba: S.renderGrid(g), grid: g, osm: F.parseOsm(osmAll), minArea: 1000, minWidth: 25, params: { wbFallback } });
    if (out.wb.refs > best) { best = out.wb.refs; wbFallback = Array.from(out.wb); }
    return { core: p.core, results: out.results };
  });
  const merged = F.mergeResults(done), whole = runScene(17, 1000, 25).results;
  assert.deepEqual(merged.map(r => r.source), whole.map(r => r.source));
  for (const [k, r] of merged.entries()) assert(Math.abs(r.area - whole[k].area) / whole[k].area < 0.05, `area ${r.area} vs ${whole[k].area}`);
  assert.deepEqual(merged.map(r => r.rank), [1, 2, 3]);
});

console.log(`\n${pass} passed${process.exitCode ? ', some FAILED' : ''}`);
