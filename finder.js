/* Drift Buddy – paved area finder core.
 * Pure functions: no DOM, no network. Works in the browser (window.DriftFinder)
 * and in Node (module.exports) so it can be unit-tested.
 *
 * Pipeline
 *   1. classifyPaved   – per-pixel "looks like asphalt/concrete" from RGB + texture
 *   2. cleanup         – majority filter, closing (fills parked cars / markings)
 *   3. subtract        – OSM buildings, water and (optionally) roads
 *   4. opening(r)      – removes anything narrower than the minimum clear width
 *   5. components      – connected regions, measured in m² and clear width
 *   6. merge with OSM  – confirm with OSM parking polygons, add OSM-only lots
 */
(function (root) {
  'use strict';
  const TILE = 256;
  const INF = 1e20;

  // ---------- Web-Mercator helpers (global pixel coords at zoom z) ----------
  const worldPx = z => TILE * Math.pow(2, z);
  const lon2x = (lon, z) => (lon + 180) / 360 * worldPx(z);
  const lat2y = (lat, z) => {
    const r = lat * Math.PI / 180;
    return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * worldPx(z);
  };
  const x2lon = (x, z) => x / worldPx(z) * 360 - 180;
  const y2lat = (y, z) => {
    const n = Math.PI - 2 * Math.PI * y / worldPx(z);
    return 180 / Math.PI * Math.atan(Math.sinh(n));
  };
  const metersPerPx = (lat, z) => 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z);

  /** Plan which tiles to fetch for bbox {s,w,n,e} at fetch zoom z.
   *  The analysis grid is the fetched mosaic downsampled by `scale`. */
  function planGrid(bbox, z, scale) {
    scale = scale || 2;
    const x0 = Math.floor(lon2x(bbox.w, z)), x1 = Math.ceil(lon2x(bbox.e, z));
    const y0 = Math.floor(lat2y(bbox.n, z)), y1 = Math.ceil(lat2y(bbox.s, z));
    const W = Math.ceil((x1 - x0) / scale) * scale, H = Math.ceil((y1 - y0) / scale) * scale;
    const tiles = [];
    for (let ty = Math.floor(y0 / TILE); ty <= Math.floor((y0 + H - 1) / TILE); ty++)
      for (let tx = Math.floor(x0 / TILE); tx <= Math.floor((x0 + W - 1) / TILE); tx++)
        tiles.push({ x: tx, y: ty, z, ox: tx * TILE - x0, oy: ty * TILE - y0 });
    const midLat = (bbox.s + bbox.n) / 2;
    const res = metersPerPx(midLat, z) * scale; // metres per analysis pixel
    const g = { z, scale, x0, y0, W, H, gw: W / scale, gh: H / scale, res, tiles, bbox };
    g.toLatLng = (i, j) => [y2lat(y0 + (j + 0.5) * scale, z), x2lon(x0 + (i + 0.5) * scale, z)];
    g.cornerToLatLng = (i, j) => [y2lat(y0 + j * scale, z), x2lon(x0 + i * scale, z)];
    g.fromLatLng = (lat, lon) => [(lon2x(lon, z) - x0) / scale, (lat2y(lat, z) - y0) / scale];
    return g;
  }

  // ---------- 1. Pixel classification ----------
  const DEFAULTS = {
    // Colour tests run after white balance (see estimateWhiteBalance), so these are for neutral colours.
    // Tuned on Esri + Maa-amet imagery of Tallinn (Ülemiste, Lasnamäe, Mustamäe, Rocca al Mare).
    satMax: 0.18,    // asphalt / concrete are near-grey
    vMin: 45,        // darker = shadow / water / dark roofs
    vMax: 205,       // brighter = snow, white roofs (raised when includeSnow)
    exgMax: 0.05,    // normalised excess green (2G-R-B)/(R+G+B); grass/trees are clearly positive
    blueMax: 22,     // B-R; water and blue roofs
    texMax: 16,      // local luminance std-dev; trees/bushes/rooftop equipment are rough
    closeM: 5,       // metres; closing radius that fills parked cars / car rows / markings
    includeSnow: false,
  };

  /** rgba: Uint8ClampedArray of W*H*4 (fetch resolution). nodata: optional Uint8Array W*H.
   *  Returns {paved, lum, nodata} on the downsampled grid. */
  function classifyPaved(rgba, W, H, scale, params) {
    const p = Object.assign({}, DEFAULTS, params || {});
    const gw = W / scale, gh = H / scale, n = gw * gh, s2 = scale * scale;
    const R = new Float32Array(n), G = new Float32Array(n), B = new Float32Array(n);
    const lum = new Float32Array(n), fine = new Float32Array(n), nod = new Uint8Array(n);
    for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
      let r = 0, g = 0, b = 0, l = 0, l2 = 0, a = 0;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const k = ((j * scale + dy) * W + i * scale + dx) * 4;
        const L = 0.299 * rgba[k] + 0.587 * rgba[k + 1] + 0.114 * rgba[k + 2];
        r += rgba[k]; g += rgba[k + 1]; b += rgba[k + 2]; l += L; l2 += L * L; a += rgba[k + 3];
      }
      const q = j * gw + i;
      R[q] = r / s2; G[q] = g / s2; B[q] = b / s2; lum[q] = l / s2;
      fine[q] = Math.sqrt(Math.max(0, l2 / s2 - (l / s2) ** 2));
      if (a / s2 < 128) nod[q] = 1;
    }
    // coarse texture: std-dev of lum in a 3x3 window (box filter on lum and lum²)
    const tex = localStd(lum, gw, gh, 1);
    const paved = new Uint8Array(n);
    const vMax = p.includeSnow ? 256 : p.vMax;
    const [wr, wg, wb] = p.wb || [1, 1, 1];
    for (let q = 0; q < n; q++) {
      if (nod[q]) continue;
      const r = R[q] * wr, g = G[q] * wg, b = B[q] * wb;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      const exg = (2 * g - r - b) / (r + g + b + 1);
      const t = Math.max(tex[q], fine[q] * 0.8);
      if (p.lenient && p.lenient[q]) {
        // inside mapped surface parking: parked cars (dark, colourful, rough) are expected, so the image
        // only vetoes vegetation, water and deep shadow
        if (exg <= p.exgMax && b - r <= p.blueMax && mx >= 25 && mx <= vMax) paved[q] = 1;
        continue;
      }
      if (sat <= p.satMax && mx >= p.vMin && mx <= vMax && exg <= p.exgMax &&
          b - r <= p.blueMax && t <= p.texMax) paved[q] = 1;
    }
    return { paved, lum, tex, nodata: nod, gw, gh };
  }

  /** Per-channel gains that make known pavement neutral grey. Aerial imagery often has a warm or
   *  green cast (Esri over Tallinn: asphalt reads R≈G>B), which otherwise makes asphalt look like grass.
   *  ref: Uint8Array on the analysis grid marking pixels that are very likely pavement (OSM roads and
   *  parking). With too few of those, falls back to the median of the scene's low-saturation pixels. */
  function estimateWhiteBalance(rgba, W, H, scale, ref, fallback) {
    const gw = W / scale, gh = H / scale;
    const pick = useRef => {
      const rs = [], gs = [], bs = [];
      for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
        const q = j * gw + i;
        if (useRef && !ref[q]) continue;
        const k = ((j * scale) * W + i * scale) * 4;
        if (rgba[k + 3] < 128) continue;
        const r = rgba[k], g = rgba[k + 1], b = rgba[k + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        if (mx < 40 || mx > 230) continue;
        if (!useRef && (mx - mn) / mx > 0.25) continue;
        // known pavement can still be under trees (OSM parking in a wood): skip clearly green pixels,
        // far greener than any colour cast, or they drag the balance towards making grass grey
        if (useRef && (2 * g - r - b) / (r + g + b) > 0.15) continue;
        rs.push(r); gs.push(g); bs.push(b);
      }
      return [rs, gs, bs];
    };
    let ch = ref ? pick(true) : null;
    const refs = ch ? ch[0].length : 0;
    // too little known pavement here (fields, forest): a neighbouring part's balance is more reliable
    // than the scene median, which in a green area turns grass grey
    if (refs < 500 && fallback) return Object.assign(fallback.slice(), { refs: 0, borrowed: true });
    if (refs < 500) ch = pick(false);
    if (ch[0].length < 500) return Object.assign([1, 1, 1], { refs: 0 });
    const med = a => { a.sort((x, y) => x - y); return a[a.length >> 1] || 1; };
    const m = ch.map(med), avg = (m[0] + m[1] + m[2]) / 3;
    return Object.assign(m.map(v => Math.min(1.33, Math.max(0.75, avg / v))), { refs: refs >= 500 ? refs : 0 });
  }

  function localStd(a, w, h, r) {
    const S = boxSum(a, w, h, r, false), S2 = boxSum(a, w, h, r, true);
    const out = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const cnt = (Math.min(w - 1, i + r) - Math.max(0, i - r) + 1) * (Math.min(h - 1, j + r) - Math.max(0, j - r) + 1);
      const q = j * w + i, m = S[q] / cnt;
      out[q] = Math.sqrt(Math.max(0, S2[q] / cnt - m * m));
    }
    return out;
  }
  function boxSum(a, w, h, r, sq) {
    const tmp = new Float64Array(w * h), out = new Float64Array(w * h);
    for (let j = 0; j < h; j++) { // horizontal pass via prefix sums
      const pre = new Float64Array(w + 1);
      for (let i = 0; i < w; i++) { const v = a[j * w + i]; pre[i + 1] = pre[i] + (sq ? v * v : v); }
      for (let i = 0; i < w; i++) tmp[j * w + i] = pre[Math.min(w, i + r + 1)] - pre[Math.max(0, i - r)];
    }
    const pre = new Float64Array(h + 1);
    for (let i = 0; i < w; i++) {
      for (let j = 0; j < h; j++) pre[j + 1] = pre[j] + tmp[j * w + i];
      for (let j = 0; j < h; j++) out[j * w + i] = pre[Math.min(h, j + r + 1)] - pre[Math.max(0, j - r)];
    }
    return out;
  }

  // ---------- 2. Morphology via exact Euclidean distance transform ----------
  // Felzenszwalb & Huttenlocher 1-D squared EDT
  function edt1d(f, n, d, v, z) {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) ** 2 + f[v[k]]; }
  }
  /** Distance (px) from every pixel to the nearest pixel where src[q] is truthy. */
  function distanceTo(src, w, h) {
    const m = Math.max(w, h), f = new Float64Array(m), d = new Float64Array(m);
    const v = new Int32Array(m), z = new Float64Array(m + 1);
    const g = new Float64Array(w * h);
    for (let i = 0; i < w; i++) {
      for (let j = 0; j < h; j++) f[j] = src[j * w + i] ? 0 : INF;
      edt1d(f, h, d, v, z);
      for (let j = 0; j < h; j++) g[j * w + i] = d[j];
    }
    const out = new Float32Array(w * h);
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) f[i] = g[j * w + i];
      edt1d(f, w, d, v, z);
      for (let i = 0; i < w; i++) out[j * w + i] = Math.sqrt(d[i]);
    }
    return out;
  }
  const invert = m => { const o = new Uint8Array(m.length); for (let q = 0; q < m.length; q++) o[q] = m[q] ? 0 : 1; return o; };
  /** Distance from each mask pixel to the nearest non-mask pixel (outside of the image counts as non-mask). */
  function insideDistance(mask, w, h) {
    // pad by one so the image border counts as background
    const W = w + 2, H = h + 2, bg = new Uint8Array(W * H).fill(1);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (mask[j * w + i]) bg[(j + 1) * W + i + 1] = 0;
    const d = distanceTo(bg, W, H), out = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) out[j * w + i] = d[(j + 1) * W + i + 1];
    return out;
  }
  function dilate(mask, w, h, r) {
    const d = distanceTo(mask, w, h), o = new Uint8Array(w * h);
    for (let q = 0; q < o.length; q++) o[q] = d[q] <= r ? 1 : 0;
    return o;
  }
  function erode(mask, w, h, r) {
    const d = insideDistance(mask, w, h), o = new Uint8Array(w * h);
    for (let q = 0; q < o.length; q++) o[q] = d[q] > r ? 1 : 0;
    return o;
  }
  const closing = (m, w, h, r) => r > 0 ? erode(dilate(m, w, h, r), w, h, r) : m;
  const opening = (m, w, h, r) => r > 0 ? dilate(erode(m, w, h, r), w, h, r) : m;

  function majority3(m, w, h) {
    const o = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      let c = 0, t = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = i + dx, y = j + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        t++; c += m[y * w + x];
      }
      o[j * w + i] = c * 2 > t ? 1 : 0;
    }
    return o;
  }

  // ---------- 3. Connected components ----------
  function components(mask, w, h) {
    const lab = new Int32Array(w * h), comps = [];
    const stack = new Int32Array(w * h);
    let next = 0;
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || lab[s]) continue;
      next++; let sp = 0; stack[sp++] = s; lab[s] = next;
      const c = { id: next, n: 0, minx: w, miny: h, maxx: 0, maxy: 0, sx: 0, sy: 0 };
      while (sp) {
        const q = stack[--sp], x = q % w, y = (q - x) / w;
        c.n++; c.sx += x; c.sy += y;
        if (x < c.minx) c.minx = x; if (x > c.maxx) c.maxx = x;
        if (y < c.miny) c.miny = y; if (y > c.maxy) c.maxy = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const t = ny * w + nx;
          if (mask[t] && !lab[t]) { lab[t] = next; stack[sp++] = t; }
        }
      }
      comps.push(c);
    }
    return { labels: lab, comps };
  }

  // ---------- Rasterisation of OSM geometry ----------
  /** rings: array of [[x,y],...] in grid px. Even-odd scanline fill. */
  function fillPolygon(rings, w, h, out, val) {
    let ymin = h, ymax = -1;
    for (const r of rings) for (const p of r) { ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]); }
    ymin = Math.max(0, Math.floor(ymin)); ymax = Math.min(h - 1, Math.ceil(ymax));
    const xs = [];
    for (let j = ymin; j <= ymax; j++) {
      const yc = j + 0.5; xs.length = 0;
      for (const r of rings) for (let k = 0; k < r.length; k++) {
        const a = r[k], b = r[(k + 1) % r.length];
        if ((a[1] <= yc) !== (b[1] <= yc)) xs.push(a[0] + (yc - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x0 = Math.max(0, Math.ceil(xs[k] - 0.5)), x1 = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5));
        for (let i = x0; i <= x1; i++) out[j * w + i] = val;
      }
    }
  }
  /** Thick polyline: marks pixels whose centre is within halfW of a segment. */
  function strokeLine(pts, halfW, w, h, out, val) {
    for (let k = 0; k + 1 < pts.length; k++) {
      const [ax, ay] = pts[k], [bx, by] = pts[k + 1];
      const x0 = Math.max(0, Math.floor(Math.min(ax, bx) - halfW)), x1 = Math.min(w - 1, Math.ceil(Math.max(ax, bx) + halfW));
      const y0 = Math.max(0, Math.floor(Math.min(ay, by) - halfW)), y1 = Math.min(h - 1, Math.ceil(Math.max(ay, by) + halfW));
      const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy || 1e-9;
      for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
        const px = i + 0.5, py = j + 0.5;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2));
        const ex = ax + t * dx - px, ey = ay + t * dy - py;
        if (ex * ex + ey * ey <= halfW * halfW) out[j * w + i] = val;
      }
    }
  }

  /** OSM maps the sea only as coastline ways, with land on the left and sea on the right. Draw the
   *  coastline as a wall, seed pixels just right of it, and flood-fill the sea side (sets out[q] = 1). */
  function seaMask(lines, w, h, out) {
    const wall = new Uint8Array(w * h), sea = new Uint8Array(w * h), stack = [];
    for (const l of lines) strokeLine(l, 1, w, h, wall, 1);
    for (const l of lines) for (let k = 0; k + 1 < l.length; k++) {
      const [ax, ay] = l[k], [bx, by] = l[k + 1], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy);
      if (L < 1e-6) continue;
      // right-hand normal in screen coords (y down) is (-dy, dx)
      for (let t = 0.5; t < L; t += 2) {
        const x = Math.floor(ax + dx * t / L - dy / L * 3), y = Math.floor(ay + dy * t / L + dx / L * 3);
        if (x >= 0 && y >= 0 && x < w && y < h && !wall[y * w + x] && !sea[y * w + x]) { sea[y * w + x] = 1; stack.push(y * w + x); }
      }
    }
    while (stack.length) {
      const q = stack.pop(), x = q % w, y = (q - x) / w;
      for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const t = ny * w + nx;
        if (!wall[t] && !sea[t]) { sea[t] = 1; stack.push(t); }
      }
    }
    // only trust the fill if it did not leak over most of the area (broken coastline in the bbox)
    let c = 0; for (let q = 0; q < w * h; q++) c += sea[q];
    if (c > 0.9 * w * h) return;
    for (let q = 0; q < w * h; q++) if (sea[q] || wall[q]) out[q] = 1;
  }

  // ---------- OSM (Overpass JSON, "out geom") ----------
  const ROAD_WIDTH_M = { motorway: 14, trunk: 12, primary: 10, secondary: 9, tertiary: 8, unclassified: 6,
    residential: 6, living_street: 5, motorway_link: 6, trunk_link: 6, primary_link: 6, secondary_link: 6,
    tertiary_link: 6, service: 4, busway: 6 };

  function buildOverpassQuery(b) {
    const bb = `${b.s},${b.w},${b.n},${b.e}`;
    return `[out:json][timeout:90];(` +
      `nwr["amenity"="parking"](${bb});` +
      `way["building"](${bb});relation["building"](${bb});` +
      `way["natural"="water"](${bb});relation["natural"="water"](${bb});way["waterway"="riverbank"](${bb});` +
      `way["natural"="coastline"](${bb});` +
      `way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|busway|[a-z]+_link)$"](${bb});` +
      `way["railway"~"^(rail|tram|light_rail)$"](${bb});` +
      // airports and military land: aprons and runways look like perfect empty lots but are off-limits
      `nwr["aeroway"~"^(aerodrome|apron|runway|taxiway|helipad)$"](${bb});` +
      `nwr["landuse"="military"](${bb});` +
      `);out geom;`;
  }

  /** Splits Overpass elements into categories with rings/lines in lat/lon. */
  function parseOsm(json) {
    const out = { parking: [], buildings: [], water: [], roads: [], rails: [], forbidden: [], coast: [] };
    for (const el of (json && json.elements) || []) {
      const t = el.tags || {};
      const rings = elementRings(el);
      if (t.amenity === 'parking') {
        const kind = t.parking || 'surface';
        if (/^(underground|multi-storey|rooftop|garage_boxes|carports)$/.test(kind)) { if (rings.length) out.buildings.push({ rings, tags: t }); continue; }
        if (rings.length) out.parking.push({ id: el.type + '/' + el.id, rings, tags: t });
        continue;
      }
      if (t.aeroway || t.landuse === 'military') {
        if (rings.length) out.forbidden.push({ rings, tags: t });
        else if (el.geometry) out.rails.push({ line: el.geometry.map(g => [g.lat, g.lon]), tags: t, halfM: t.aeroway === 'runway' ? 30 : 15 });
        continue;
      }
      if (t.building) { if (rings.length) out.buildings.push({ rings, tags: t }); continue; }
      if (t.natural === 'coastline' && el.geometry) { out.coast.push({ line: el.geometry.map(g => [g.lat, g.lon]) }); continue; }
      if (t.natural === 'water' || t.waterway === 'riverbank') { if (rings.length) out.water.push({ rings, tags: t }); continue; }
      if (t.highway && el.type === 'way' && el.geometry) {
        if (t.area === 'yes' || t.service === 'parking_aisle' || t.service === 'drive-through') continue;
        out.roads.push({ line: el.geometry.map(g => [g.lat, g.lon]), tags: t });
        continue;
      }
      if (t.railway && el.geometry) out.rails.push({ line: el.geometry.map(g => [g.lat, g.lon]), tags: t });
    }
    return out;
  }
  function elementRings(el) {
    if (el.type === 'way' && el.geometry && el.geometry.length > 2) {
      const g = el.geometry, closed = g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
      return closed ? [g.map(p => [p.lat, p.lon])] : [];
    }
    if (el.type === 'relation' && el.members) {
      // join member ways into closed rings (outer and inner; even-odd fill handles holes)
      const segs = el.members.filter(m => m.type === 'way' && m.geometry && m.geometry.length > 1)
        .map(m => m.geometry.map(p => [p.lat, p.lon]));
      return joinRings(segs);
    }
    return [];
  }
  function joinRings(segs) {
    const eq = (a, b) => a[0] === b[0] && a[1] === b[1];
    const rings = [], pool = segs.slice();
    while (pool.length) {
      let cur = pool.shift().slice(), guard = 0;
      while (!eq(cur[0], cur[cur.length - 1]) && guard++ < 1000) {
        const end = cur[cur.length - 1];
        const k = pool.findIndex(s => eq(s[0], end) || eq(s[s.length - 1], end));
        if (k < 0) break;
        const s = pool.splice(k, 1)[0];
        cur = cur.concat(eq(s[0], end) ? s.slice(1) : s.slice().reverse().slice(1));
      }
      if (cur.length > 3 && eq(cur[0], cur[cur.length - 1])) rings.push(cur);
    }
    return rings;
  }

  // ---------- Outline tracing (for drawing / GeoJSON) ----------
  /** Returns the longest boundary loop of label `id` as pixel-corner coords. */
  function traceOutline(labels, w, h, id, c) {
    const W1 = w + 1, edges = new Map();
    const add = (ax, ay, bx, by) => {
      const k = ay * W1 + ax;
      if (!edges.has(k)) edges.set(k, []);
      edges.get(k).push(by * W1 + bx);
    };
    const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && labels[y * w + x] === id;
    for (let y = c.miny; y <= c.maxy; y++) for (let x = c.minx; x <= c.maxx; x++) {
      if (!at(x, y)) continue;
      if (!at(x, y - 1)) add(x, y, x + 1, y);           // top, going right
      if (!at(x + 1, y)) add(x + 1, y, x + 1, y + 1);   // right, going down
      if (!at(x, y + 1)) add(x + 1, y + 1, x, y + 1);   // bottom, going left
      if (!at(x - 1, y)) add(x, y + 1, x, y);           // left, going up
    }
    let best = [];
    while (edges.size) {
      const start = edges.keys().next().value, loop = [];
      let k = start;
      for (let guard = 0; guard < 4 * w * h + 4; guard++) {
        const list = edges.get(k);
        if (!list || !list.length) break;
        const nx = list.pop(); if (!list.length) edges.delete(k);
        loop.push([k % W1, Math.floor(k / W1)]);
        k = nx;
        if (k === start) break;
      }
      if (loop.length > best.length) best = loop;
    }
    return simplify(best, 0.9);
  }
  function simplify(pts, tol) {
    if (pts.length < 5) return pts;
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length) {
      const [a, b] = st.pop(); let md = 0, mi = -1;
      const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy) || 1;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + bx * ay - by * ax) / L;
        if (d > md) { md = d; mi = i; }
      }
      if (md > tol) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  // ---------- Main analysis ----------
  /**
   * input: { rgba, grid (from planGrid), osm (from parseOsm or null), tileNodata (Uint8Array W*H or null),
   *          minArea (m²), minWidth (m), params: {...DEFAULTS, excludeRoads, useImagery, useOsm} }
   * returns { results: [...], masks: {paved, final}, labels }
   */
  function analyze(input) {
    const g = input.grid, w = g.gw, h = g.gh, res = g.res, n = w * h;
    const P = Object.assign({ excludeRoads: true, useImagery: true, useOsm: true }, DEFAULTS, input.params || {});
    const minArea = input.minArea, minWidth = input.minWidth;
    const toPx = rings => rings.map(r => r.map(([la, lo]) => g.fromLatLng(la, lo)));
    const osm = Object.assign({ parking: [], buildings: [], water: [], roads: [], rails: [], forbidden: [], coast: [] }, input.osm || {});

    // obstacle mask: buildings, water, roads, rails
    const block = new Uint8Array(n);
    for (const b of osm.buildings) fillPolygon(toPx(b.rings), w, h, block, 1);
    for (const b of osm.water) fillPolygon(toPx(b.rings), w, h, block, 1);
    for (const b of osm.forbidden) fillPolygon(toPx(b.rings), w, h, block, 1);
    if (osm.coast.length) seaMask(osm.coast.map(c => toPx([c.line])[0]), w, h, block);
    if (P.excludeRoads) {
      for (const r of osm.roads) {
        const wm = (ROAD_WIDTH_M[r.tags.highway] || 6) * (r.tags.lanes ? Math.max(1, +r.tags.lanes / 2) : 1);
        strokeLine(toPx([r.line])[0], wm / 2 / res, w, h, block, 1);
      }
    }
    for (const r of osm.rails) strokeLine(toPx([r.line])[0], (r.halfM || 3) / res, w, h, block, 1);
    const blockD = dilate(block, w, h, 1); // 1 px safety margin around obstacles

    // OSM parking label raster (value = index+1)
    const park = new Int32Array(n);
    osm.parking.forEach((pk, k) => fillPolygon(toPx(pk.rings), w, h, park, k + 1));

    const radius = Math.max(1, minWidth / 2 / res);
    let paved = new Uint8Array(n), finalMask = new Uint8Array(n), labels = new Int32Array(n), comps = [];
    let inside = new Float32Array(n);
    let wb = [1, 1, 1];
    let nodata = new Uint8Array(n);
    const haveImg = P.useImagery && (input.rgba || input.pre);
    if (haveImg) {
      let cls;
      if (input.pre) {
        // classification kept from an earlier run (it does not depend on the size filters)
        cls = input.pre; wb = input.pre.wb || wb;
      } else {
        if (!P.wb) {
          // known pavement: centre lines of OSM roads (narrow, so verges stay out) and parking minus buildings
          const ref = new Uint8Array(n);
          for (const r of osm.roads) strokeLine(toPx([r.line])[0], 1.5 / res, w, h, ref, 1);
          for (let q = 0; q < n; q++) if (park[q]) ref[q] = 1;
          for (const b of osm.buildings) fillPolygon(toPx(b.rings), w, h, ref, 0);
          for (const b of osm.water) fillPolygon(toPx(b.rings), w, h, ref, 0);
          wb = estimateWhiteBalance(input.rgba, g.W, g.H, g.scale, ref, P.wbFallback);
        } else wb = P.wb;
        const lenient = new Uint8Array(n);
        for (let q = 0; q < n; q++) lenient[q] = park[q] ? 1 : 0;
        cls = classifyPaved(input.rgba, g.W, g.H, g.scale, Object.assign({}, P, { wb, lenient }));
      }
      paved = cls.paved; nodata = cls.nodata;
      let m = majority3(paved, w, h);
      for (let q = 0; q < n; q++) if (blockD[q]) m[q] = 0; // so closing cannot bridge lots to roads/roofs
      m = closing(m, w, h, P.closeM / res);
      for (let q = 0; q < n; q++) if (blockD[q] || cls.nodata[q]) m[q] = 0;
      m = opening(m, w, h, radius - 0.5);
      finalMask = m;
      inside = insideDistance(finalMask, w, h);
      const cc = components(finalMask, w, h);
      labels = cc.labels; comps = cc.comps;
    }

    const results = [];
    const parkHits = new Map(); // parking index -> pixels confirmed by imagery
    for (const c of comps) {
      const area = c.n * res * res;
      if (area < minArea) continue;
      let best = -1, bx = 0, by = 0, osmPx = 0; const hits = new Map();
      for (let y = c.miny; y <= c.maxy; y++) for (let x = c.minx; x <= c.maxx; x++) {
        const q = y * w + x; if (labels[q] !== c.id) continue;
        if (inside[q] > best) { best = inside[q]; bx = x; by = y; }
        if (park[q]) { osmPx++; hits.set(park[q], (hits.get(park[q]) || 0) + 1); }
      }
      const clear = 2 * Math.max(0, best - 0.5) * res;
      if (clear < minWidth * 0.95) continue;
      let tags = null, topHit = 0;
      for (const [k, v] of hits) { parkHits.set(k, (parkHits.get(k) || 0) + v); if (v > topHit) { topHit = v; tags = osm.parking[k - 1].tags; } }
      const osmFrac = osmPx / c.n;
      results.push(makeResult(g, {
        source: osmFrac > 0.15 ? 'imagery+osm' : 'imagery', area, clear, center: [bx, by],
        outline: traceOutline(labels, w, h, c.id, c), tags, osmFrac,
      }));
    }

    // OSM-only lots: surface parking the imagery did not (fully) confirm
    if (P.useOsm && osm.parking.length) {
      const pm = new Uint8Array(n);
      for (let q = 0; q < n; q++) pm[q] = park[q] && !block[q] ? 1 : 0;
      const din = insideDistance(pm, w, h);
      const stats = new Map();
      for (let q = 0; q < n; q++) {
        const k = park[q]; if (!k || !pm[q]) continue;
        let s = stats.get(k);
        if (!s) { s = { n: 0, best: -1, bx: 0, by: 0, minx: w, miny: h, maxx: 0, maxy: 0 }; stats.set(k, s); }
        const x = q % w, y = (q - x) / w;
        s.n++; if (din[q] > s.best) { s.best = din[q]; s.bx = x; s.by = y; }
        s.minx = Math.min(s.minx, x); s.maxx = Math.max(s.maxx, x); s.miny = Math.min(s.miny, y); s.maxy = Math.max(s.maxy, y);
      }
      for (const [k, s] of stats) {
        if ((parkHits.get(k) || 0) > 0.4 * s.n) continue; // already reported via imagery
        const area = s.n * res * res, clear = 2 * Math.max(0, s.best - 0.5) * res;
        if (area < minArea || clear < minWidth * 0.95) continue;
        const pk = osm.parking[k - 1];
        results.push(makeResult(g, {
          source: 'osm', area, clear, center: [s.bx, s.by], tags: pk.tags, osmFrac: 1,
          outlineLatLng: pk.rings[0],
          imageryFrac: haveImg ? (parkHits.get(k) || 0) / s.n : null,
        }));
      }
    }

    results.sort((a, b) => rank(b) - rank(a));
    results.forEach((r, i) => r.rank = i + 1);
    return { results, masks: { paved, final: finalMask, block, nodata }, labels, grid: g, wb };
  }
  const CONF = { 'imagery+osm': 3, imagery: 2, osm: 2 };
  function rank(r) { return CONF[r.source] * 1000 + Math.min(r.clearWidth, 200) * 3 + Math.sqrt(r.area); }

  function makeResult(g, o) {
    const t = o.tags || {};
    const notes = [];
    if (t.access && /^(private|no|customers|permit|delivery)$/.test(t.access)) notes.push(`access=${t.access}`);
    if (t.surface && !/^(asphalt|concrete|paved|paving_stones|concrete:plates|sett)$/.test(t.surface)) notes.push(`surface=${t.surface}`);
    if (o.source === 'imagery') notes.push('not mapped as parking in OSM – could be a flat roof, sports court, plaza or yard; check the photo');
    if (o.source === 'osm') notes.push(o.imageryFrac === null ? 'from OSM only' : 'OSM parking, imagery did not confirm (snow, shadow, gravel or trees?)');
    const outline = o.outlineLatLng || o.outline.map(([x, y]) => g.cornerToLatLng(x, y));
    return {
      source: o.source,
      confidence: o.source === 'imagery+osm' ? 'high' : 'medium',
      area: Math.round(o.area),
      clearWidth: Math.round(o.clear),
      center: g.toLatLng(o.center[0], o.center[1]),
      name: t.name || null,
      access: t.access || null,
      surface: t.surface || null,
      osmFrac: Math.round(o.osmFrac * 100) / 100,
      notes,
      outline,
    };
  }

  // ---------- Big areas: search in parts ----------
  /** Split bbox into parts of at most `side` x `side` tiles at zoom z, each fetched with `margin`
   *  extra tiles all round so lots that cross a part's edge are still measured. A result is kept only by the part whose core holds its
   *  best spot. Parts are ordered from the middle of the area outwards. */
  function planChunks(bbox, z, side, margin) {
    side = side || 16; margin = margin == null ? 1 : margin;
    const core = side - 2 * margin; // tiles per part that are not margin
    const tx0 = Math.floor(lon2x(bbox.w, z) / TILE), tx1 = Math.floor(lon2x(bbox.e, z) / TILE);
    const ty0 = Math.floor(lat2y(bbox.n, z) / TILE), ty1 = Math.floor(lat2y(bbox.s, z) / TILE);
    const tLon = t => x2lon(t * TILE, z), tLat = t => y2lat(t * TILE, z);
    // an area that fits in one part (margin included) is fetched as a single part, exactly as drawn
    const fits = (tx1 - tx0 + 1) <= side && (ty1 - ty0 + 1) <= side;
    const nx = fits ? 1 : Math.ceil((tx1 - tx0 + 1) / core), ny = fits ? 1 : Math.ceil((ty1 - ty0 + 1) / core);
    const mid = [(bbox.s + bbox.n) / 2, (bbox.w + bbox.e) / 2], chunks = [];
    for (let cy = 0; cy < ny; cy++) for (let cx = 0; cx < nx; cx++) {
      let a0x, a1x, a0y, a1y, fx0, fx1, fy0, fy1; // tile ranges: core (a) and fetched (f), inclusive
      if (fits) { a0x = tx0; a1x = tx1; a0y = ty0; a1y = ty1; fx0 = tx0; fx1 = tx1; fy0 = ty0; fy1 = ty1; }
      else {
        a0x = tx0 + cx * core; a1x = Math.min(tx1, a0x + core - 1); a0y = ty0 + cy * core; a1y = Math.min(ty1, a0y + core - 1);
        fx0 = a0x - margin; fx1 = a1x + margin; fy0 = a0y - margin; fy1 = a1y + margin;
      }
      const c = { s: Math.max(bbox.s, tLat(a1y + 1)), n: Math.min(bbox.n, tLat(a0y)), w: Math.max(bbox.w, tLon(a0x)), e: Math.min(bbox.e, tLon(a1x + 1)) };
      const fetch = fits ? Object.assign({}, bbox) : { s: tLat(fy1 + 1), n: tLat(fy0), w: tLon(fx0), e: tLon(fx1 + 1) };
      const d = Math.hypot((c.s + c.n) / 2 - mid[0], ((c.w + c.e) / 2 - mid[1]) * Math.cos(mid[0] * Math.PI / 180));
      chunks.push({ key: `${z}/${cx}/${cy}`, core: c, bbox: fetch, tiles: (fx1 - fx0 + 1) * (fy1 - fy0 + 1), d });
    }
    chunks.sort((p, q) => p.d - q.d);
    return chunks;
  }

  /** 0/1 Uint8Array <-> bit-packed, to keep the analysis of many parts in memory. */
  function packBits(m) {
    const o = new Uint8Array((m.length + 7) >> 3);
    for (let q = 0; q < m.length; q++) if (m[q]) o[q >> 3] |= 1 << (q & 7);
    return { n: m.length, bits: o };
  }
  function unpackBits(p) {
    const m = new Uint8Array(p.n);
    for (let q = 0; q < p.n; q++) m[q] = (p.bits[q >> 3] >> (q & 7)) & 1;
    return m;
  }

  function pointInRing(pt, ring) {
    const [y, x] = pt; let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [yi, xi] = ring[i], [yj, xj] = ring[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  const inBox = ([la, lo], b) => la >= b.s && la < b.n && lo >= b.w && lo < b.e;

  /** Combine the results of several parts: keep those whose best spot is in the part's core,
   *  drop any whose best spot falls inside a bigger result already kept, then rank them all. */
  function mergeResults(parts) {
    const all = [];
    for (const p of parts) for (const r of p.results) if (inBox(r.center, p.core)) all.push(r);
    all.sort((a, b) => b.area - a.area);
    const kept = [];
    for (const r of all) if (!kept.some(k => pointInRing(r.center, k.outline))) kept.push(r);
    kept.sort((a, b) => rank(b) - rank(a));
    return kept.map((r, i) => Object.assign({}, r, { rank: i + 1 }));
  }

  function toGeoJSON(results) {
    return {
      type: 'FeatureCollection',
      features: results.flatMap(r => {
        const ring = r.outline.map(([la, lo]) => [+lo.toFixed(7), +la.toFixed(7)]);
        if (ring.length && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) ring.push(ring[0]);
        const props = { rank: r.rank, source: r.source, confidence: r.confidence, area_m2: r.area,
          clear_width_m: r.clearWidth, name: r.name, access: r.access, surface: r.surface, notes: r.notes.join('; ') };
        return [
          { type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [ring] } },
          { type: 'Feature', properties: Object.assign({ kind: 'best spot' }, props),
            geometry: { type: 'Point', coordinates: [+r.center[1].toFixed(7), +r.center[0].toFixed(7)] } },
        ];
      }),
    };
  }

  const api = { TILE, DEFAULTS, lon2x, lat2y, x2lon, y2lat, metersPerPx, planGrid, classifyPaved, estimateWhiteBalance, distanceTo,
    insideDistance, dilate, erode, closing, opening, majority3, components, fillPolygon, strokeLine, seaMask,
    buildOverpassQuery, parseOsm, traceOutline, simplify, analyze, toGeoJSON, planChunks, packBits, unpackBits, pointInRing, mergeResults };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DriftFinder = api;
})(typeof self !== 'undefined' ? self : this);
