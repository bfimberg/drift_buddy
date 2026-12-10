// Synthetic test scene: a fake "satellite" image + matching OSM data, defined in metres
// around a centre point so it can be rendered at any zoom/tile layout.
const F = require('../finder.js');

const CENTER = [59.4000, 24.7000];
const mLat = 1 / 111320, mLon = 1 / (111320 * Math.cos(CENTER[0] * Math.PI / 180));
const ll = (dx, dy) => [CENTER[0] + dy * mLat, CENTER[1] + dx * mLon]; // dx east, dy north (m)
const rect = (x0, y0, x1, y1) => [[ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)]];

// features in metres (x east, y north)
const FEATURES = {
  lotA: [-250, 0, -130, 80],     // 120x80 asphalt with parked cars, mapped as parking  -> imagery+osm
  lotB: [60, 60, 130, 110],      // 70x50 bare concrete, NOT in OSM                        -> imagery
  osmOnly: [100, -150, 180, -90],// 80x60 mapped parking but covered in trees/grass       -> osm
  small: [-60, -120, -40, -100], // 20x20 asphalt                                          -> filtered out
  roof: [-40, 40, 20, 80],       // 60x40 grey flat roof, mapped building                  -> excluded
  lake: [150, 150, 260, 230],
  road: { y: -10, x0: -300, x1: 300, w: 8 }, // 8 m asphalt road
};
const BBOX = { s: CENTER[0] - 250 * mLat, n: CENTER[0] + 250 * mLat, w: CENTER[1] - 300 * mLon, e: CENTER[1] + 300 * mLon };

const osmJson = () => {
  let id = 1;
  const way = (ring, tags) => ({ type: 'way', id: id++, tags, geometry: ring.map(([lat, lon]) => ({ lat, lon })) });
  const r = FEATURES.road;
  return { elements: [
    way(rect(...FEATURES.lotA)[0], { amenity: 'parking', surface: 'asphalt', name: 'Test Lot A' }),
    way(rect(...FEATURES.osmOnly)[0], { amenity: 'parking', access: 'customers' }),
    way(rect(...FEATURES.roof)[0], { building: 'retail' }),
    way(rect(...FEATURES.lake)[0], { natural: 'water' }),
    way([ll(r.x0, r.y), ll(r.x1, r.y)], { highway: 'secondary' }),
  ] };
};

// deterministic noise
function hash(x, y) { let h = (x * 374761393 + y * 668265263) | 0; h = (h ^ (h >>> 13)) * 1274126177 | 0; return ((h ^ (h >>> 16)) >>> 0) / 4294967296; }
const inR = (x, y, [x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/** Colour of the ground at metre offset (x,y). */
function colorAt(x, y) {
  const n = hash(Math.floor(x * 3), Math.floor(y * 3)) - 0.5;
  const f = FEATURES;
  if (inR(x, y, f.lake)) return [30 + n * 6, 50 + n * 6, 70 + n * 8];
  if (inR(x, y, f.roof)) return [150 + n * 6, 150 + n * 6, 152 + n * 6];
  if (inR(x, y, f.lotA)) {
    // parking rows: cars 2x4.5 m every 2.6 m in rows at y = 10, 30, 50, 70
    const ry = (y - f.lotA[1]) % 20, rx = (x - f.lotA[0]) % 2.6;
    if (ry > 3 && ry < 7.5 && rx < 2 && hash(Math.floor((x - f.lotA[0]) / 2.6), Math.floor(y / 20)) < 0.6) {
      const c = hash(Math.floor(x / 2.6), 7) ; return c < 0.3 ? [200, 30, 30] : c < 0.6 ? [230, 230, 235] : [25, 25, 30];
    }
    if (ry < 0.15) return [220, 220, 220]; // line marking
    return [95 + n * 14, 96 + n * 14, 100 + n * 14];
  }
  if (inR(x, y, f.lotB) || inR(x, y, f.small)) return [165 + n * 12, 163 + n * 12, 158 + n * 12];
  if (Math.abs(y - f.road.y) <= f.road.w / 2 && x >= f.road.x0 && x <= f.road.x1) return [90 + n * 10, 90 + n * 10, 95 + n * 10];
  // trees (incl. over osmOnly lot): blobby dark green
  const t = hash(Math.floor(x / 6), Math.floor(y / 6));
  if (t < 0.25 || inR(x, y, f.osmOnly)) { const k = hash(Math.floor(x), Math.floor(y)); return [40 + k * 30, 75 + k * 40, 35 + k * 20]; }
  return [85 + n * 25, 120 + n * 25, 60 + n * 20]; // grass
}

/** Render tile (z,x,y) to RGBA buffer. */
function renderTile(z, tx, ty) {
  const buf = Buffer.alloc(256 * 256 * 4);
  for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
    const lat = F.y2lat(ty * 256 + j + 0.5, z), lon = F.x2lon(tx * 256 + i + 0.5, z);
    const x = (lon - CENTER[1]) / mLon, y = (lat - CENTER[0]) / mLat;
    const c = colorAt(x, y), k = (j * 256 + i) * 4;
    buf[k] = Math.max(0, Math.min(255, c[0])); buf[k + 1] = Math.max(0, Math.min(255, c[1]));
    buf[k + 2] = Math.max(0, Math.min(255, c[2])); buf[k + 3] = 255;
  }
  return buf;
}

/** Mosaic for a planned grid. */
function renderGrid(g) {
  const rgba = new Uint8ClampedArray(g.W * g.H * 4);
  for (const t of g.tiles) {
    const tb = renderTile(t.z, t.x, t.y);
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const X = t.ox + i, Y = t.oy + j;
      if (X < 0 || Y < 0 || X >= g.W || Y >= g.H) continue;
      const s = (j * 256 + i) * 4, d = (Y * g.W + X) * 4;
      rgba[d] = tb[s]; rgba[d + 1] = tb[s + 1]; rgba[d + 2] = tb[s + 2]; rgba[d + 3] = 255;
    }
  }
  return rgba;
}

// minimal PNG encoder
const zlib = require('zlib');
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]), c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
  return Buffer.concat([len, td, c]);
}
function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let j = 0; j < h; j++) { raw[j * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + j * w * 4, w * 4).copy(raw, j * (w * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { CENTER, BBOX, FEATURES, osmJson, renderTile, renderGrid, png, ll };
