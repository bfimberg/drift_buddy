/* Drift Buddy UI: map, area selection, fetching tiles + OSM, running DriftFinder.analyze */
{
  const F = window.DriftFinder;
  const $ = id => document.getElementById(id);
  const MAX_TILES = 12000;     // per search, all parts together (please be kind to the free tile servers)
  const MAX_PARTS = 250;       // without imagery: OpenStreetMap only
  let CHUNK_TILES = 16;        // part size in tiles (incl. margin); tests make it smaller
  const MAX_LIST = 200;
  const COLORS = { 'imagery+osm': '#ffd21f', imagery: '#4cc9f0', osm: '#ff7eb6' };
  const SRC_URL = {
    esri: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maaamet: 'https://tiles.maaamet.ee/tm/tms/1.0.0/foto@GMC/{z}/{x}/{-y}.jpg',
  };
  const directTile = (src, z, x, y) => SRC_URL[src].replace('{z}', z).replace('{x}', x).replace('{-y}', (1 << z) - 1 - y).replace('{y}', y);
  let useProxy = false;
  // declared up front: restoring a saved area on page load calls updateAreaInfo(), which reads `busy`
  let busy = false, lastRun = null, maskOverlay = null, results = [];

  // ---------- settings remembered between visits ----------
  const KEY = 'driftbuddy.v1';
  const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({
        minArea: $('minArea').value, minWidth: $('minWidth').value, detail: $('detail').value, imgSrc: $('imgSrc').value,
        useImg: $('useImg').checked, useOsm: $('useOsm').checked, snow: $('snow').checked,
        view: [map.getCenter().lat, map.getCenter().lng, map.getZoom()],
        bbox: bbox && [bbox.s, bbox.w, bbox.n, bbox.e],
      }));
    } catch (e) { /* storage unavailable */ }
  };
  for (const k of ['minArea', 'minWidth', 'detail', 'imgSrc']) if (saved[k]) $(k).value = saved[k];
  for (const k of ['useImg', 'useOsm', 'snow']) if (typeof saved[k] === 'boolean') $(k).checked = saved[k];

  // ---------- map ----------
  const view = saved.view || [59.437, 24.7536, 13]; // Tallinn
  const map = L.map('map', { zoomControl: true }).setView([view[0], view[1]], view[2]);
  const base = {
    'Esri satellite': L.tileLayer(SRC_URL.esri, { maxZoom: 19, maxNativeZoom: 19, attribution: 'Imagery © Esri, Maxar, Earthstar Geographics' }),
    'Maa-amet orthophoto': L.tileLayer('https://tiles.maaamet.ee/tm/tms/1.0.0/foto@GMC/{z}/{x}/{y}.jpg', { tms: true, maxZoom: 19, maxNativeZoom: 18, attribution: 'Orthophoto © Maa- ja Ruumiamet' }),
    'OpenStreetMap': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }),
  };
  base['Esri satellite'].addTo(map);
  const resultLayer = L.layerGroup().addTo(map);
  L.control.layers(base, { 'Results': resultLayer }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);
  map.on('moveend', save);

  // ---------- area selection ----------
  let bbox = null, bboxRect = null, drawing = false, start = null;
  function setBbox(b) {
    bbox = b;
    if (bboxRect) bboxRect.remove();
    bboxRect = L.rectangle([[b.s, b.w], [b.n, b.e]], { color: '#ffd21f', weight: 2, dashArray: '6 6', fill: false, interactive: false }).addTo(map);
    updateAreaInfo(); save();
  }
  function bboxKm2(b) {
    const h = (b.n - b.s) * 111.32, w = (b.e - b.w) * 111.32 * Math.cos((b.s + b.n) / 2 * Math.PI / 180);
    return { w, h, a: w * h };
  }
  function updateAreaInfo() {
    if (!bbox) return;
    const k = bboxKm2(bbox), chunks = F.planChunks(bbox, +$('detail').value, CHUNK_TILES, 1);
    const tiles = chunks.reduce((a, c) => a + c.tiles, 0), useImg = $('useImg').checked;
    const too = useImg ? tiles > MAX_TILES : chunks.length > MAX_PARTS;
    // rough time: tiles download ~15/s, plus a few seconds of OpenStreetMap per part
    const mins = ((useImg ? tiles / 15 : 0) + chunks.length * 6) / 60;
    $('area').innerHTML = `${k.w.toFixed(2)} × ${k.h.toFixed(2)} km (${k.a.toFixed(k.a < 10 ? 2 : 0)} km²)` +
      (useImg ? `, ${tiles.toLocaleString('en')} image tiles` : '') +
      (chunks.length > 1 ? `, searched in ${chunks.length} parts, about ${mins < 1.5 ? '1 min' : Math.round(mins) + ' min'}` : '') +
      (too ? `<br><span class="warn">Too large for this detail level (max ${useImg ? MAX_TILES.toLocaleString('en') + ' tiles' : MAX_PARTS + ' parts'}). Pick a smaller area or "Fast".</span>` : '');
    $('area').classList.toggle('warn', false);
    $('goBtn').disabled = too && !busy;
  }
  $('drawBtn').onclick = () => {
    drawing = !drawing;
    $('drawBtn').classList.toggle('on', drawing);
    document.body.classList.toggle('drawing', drawing);
    if (drawing) { map.dragging.disable(); map.touchZoom.disable(); } else { map.dragging.enable(); map.touchZoom.enable(); }
    $('status').textContent = drawing ? 'Press and drag on the map to draw the search rectangle.' : '';
  };
  // pointer events so drawing works with a finger on phones/tablets as well as with a mouse
  let tmpRect = null;
  const mapEl = map.getContainer();
  const ptLatLng = ev => map.mouseEventToLatLng(ev);
  mapEl.addEventListener('pointerdown', ev => {
    if (!drawing || ev.button > 0) return;
    start = ptLatLng(ev); mapEl.setPointerCapture(ev.pointerId); ev.preventDefault();
  });
  mapEl.addEventListener('pointermove', ev => {
    if (!drawing || !start) return;
    const b = L.latLngBounds(start, ptLatLng(ev));
    if (tmpRect) tmpRect.setBounds(b); else tmpRect = L.rectangle(b, { color: '#ffd21f', weight: 2, fillOpacity: 0.08, interactive: false }).addTo(map);
  });
  const endDraw = ev => {
    if (!drawing || !start) return;
    const b = L.latLngBounds(start, ptLatLng(ev)); start = null;
    if (tmpRect) { tmpRect.remove(); tmpRect = null; }
    $('drawBtn').click();
    if (Math.abs(b.getNorth() - b.getSouth()) < 1e-5) return;
    setBbox({ s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() });
  };
  mapEl.addEventListener('pointerup', endDraw);
  mapEl.addEventListener('pointercancel', () => { start = null; if (tmpRect) { tmpRect.remove(); tmpRect = null; } });
  // a square search area around a point, sized to suit the chosen detail level
  const SIDE_KM = { 16: 5, 17: 2.5, 18: 1.2 };
  function areaAround(lat, lng) {
    const half = SIDE_KM[$('detail').value] / 2, dLat = half / 111.32, dLng = half / (111.32 * Math.cos(lat * Math.PI / 180));
    const b = { s: lat - dLat, w: lng - dLng, n: lat + dLat, e: lng + dLng };
    map.fitBounds([[b.s, b.w], [b.n, b.e]], { padding: [20, 20] });
    setBbox(b);
  }
  $('placeForm').onsubmit = async ev => {
    ev.preventDefault();
    const q = $('place').value.trim(); if (!q) return;
    $('placeBtn').disabled = true; status('Looking up "' + q + '"…');
    try {
      // Nominatim (OSM geocoder): one request per search, as its usage policy asks
      const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(q), { headers: { 'Accept-Language': navigator.language || 'en' } });
      const hits = r.ok ? await r.json() : [];
      if (!hits.length) { status('No place found for "' + q + '". Try a town or street name.'); return; }
      const h = hits[0];
      areaAround(+h.lat, +h.lon);
      status(`Search area set around ${h.display_name.split(',').slice(0, 3).join(',')}. Draw a rectangle to change it.`);
    } catch (e) { status('Place search failed: ' + e.message); }
    finally { $('placeBtn').disabled = false; }
  };
  $('locateBtn').onclick = () => {
    if (!navigator.geolocation) { status('Your browser cannot share its location.'); return; }
    status('Finding your location…');
    navigator.geolocation.getCurrentPosition(
      p => { areaAround(p.coords.latitude, p.coords.longitude); status('Search area set around your location.'); },
      e => status('Could not get your location (' + e.message + ').'),
      { enableHighAccuracy: false, timeout: 15000 });
  };
  $('viewBtn').onclick = () => {
    const b = map.getBounds();
    setBbox({ s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() });
  };
  $('detail').onchange = () => { updateAreaInfo(); save(); };
  $('useImg').addEventListener('change', updateAreaInfo);
  for (const id of ['minArea', 'minWidth', 'imgSrc', 'useImg', 'useOsm', 'snow']) $(id).addEventListener('change', save);
  $('presets').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    $('minArea').value = b.dataset.a; $('minWidth').value = b.dataset.w; save();
    refilter();
  };
  // a link like #b=s,w,n,e&a=3000&w=40&d=17&src=esri opens with that search ready
  const hp = new URLSearchParams(location.hash.slice(1));
  if (hp.get('a')) $('minArea').value = +hp.get('a');
  if (hp.get('w')) $('minWidth').value = +hp.get('w');
  if (['16', '17', '18'].includes(hp.get('d'))) $('detail').value = hp.get('d');
  if (SRC_URL[hp.get('src')]) $('imgSrc').value = hp.get('src');
  const hb = (hp.get('b') || '').split(',').map(Number);
  if (hb.length === 4 && hb.every(isFinite)) {
    saved.bbox = hb;
    map.fitBounds([[hb[0], hb[1]], [hb[2], hb[3]]], { padding: [20, 20] });
  }
  function shareLink() {
    const p = new URLSearchParams({ a: $('minArea').value, w: $('minWidth').value, d: $('detail').value, src: $('imgSrc').value });
    if (bbox) p.set('b', [bbox.s, bbox.w, bbox.n, bbox.e].map(v => v.toFixed(5)).join(','));
    return location.href.split('#')[0] + '#' + p.toString().replace(/%2C/g, ',');
  }
  $('shareBtn').onclick = async () => {
    const url = shareLink();
    history.replaceState(null, '', url);
    try { await navigator.clipboard.writeText(url); status('Link copied: it opens this search area and these sizes.'); }
    catch (e) { status('Link: ' + url); }
  };
  if (saved.bbox) setBbox({ s: saved.bbox[0], w: saved.bbox[1], n: saved.bbox[2], e: saved.bbox[3] });

  // ---------- fetching ----------
  const status = (t, frac) => {
    $('status').textContent = t;
    if (frac == null) $('prog').hidden = true; else { $('prog').hidden = false; $('prog').value = frac; }
  };
  // serve.py (local) proxies + caches tiles and Overpass; the hosted site fetches them directly (all send CORS headers)
  const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  async function detectProxy() {
    if (!LOCAL) return false;
    try { const r = await fetch('proxy/ping', { cache: 'no-store' }); return r.ok; } catch (e) { return false; }
  }

  async function loadTile(src, t) {
    const url = useProxy ? `proxy/tile/${src}/${t.z}/${t.x}/${t.y}` : directTile(src, t.z, t.x, t.y);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(url, { mode: 'cors' });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await createImageBitmap(await r.blob());
      } catch (e) {
        if (attempt === 2) throw e;
        await new Promise(res => setTimeout(res, 500 * (attempt + 1)));
      }
    }
  }

  async function buildMosaic(g, src, onProgress) {
    const cv = document.createElement('canvas'); cv.width = g.W; cv.height = g.H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const probe = document.createElement('canvas'); probe.width = probe.height = 32;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    let done = 0, failed = 0, blank = 0, idx = 0;
    const worker = async () => {
      while (idx < g.tiles.length) {
        const t = g.tiles[idx++];
        try {
          const bmp = await loadTile(src, t);
          if (bmp && !isPlaceholder(bmp, pctx)) ctx.drawImage(bmp, t.ox, t.oy); else blank++;
        } catch (e) { failed++; }
        onProgress(++done / g.tiles.length);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    if (failed === g.tiles.length) throw new Error('Could not download any imagery tiles (blocked by the browser or offline). Check your internet connection or try the other imagery source.');
    return { rgba: ctx.getImageData(0, 0, g.W, g.H).data, failed, blank };
  }
  // Esri returns a flat grey "Map data not yet available" tile where it has no imagery.
  function isPlaceholder(bmp, pctx) {
    pctx.clearRect(0, 0, 32, 32); pctx.drawImage(bmp, 0, 0, 32, 32);
    const d = pctx.getImageData(0, 0, 32, 32).data; let s = 0, s2 = 0;
    for (let k = 0; k < d.length; k += 4) { const l = (d[k] + d[k + 1] + d[k + 2]) / 3; s += l; s2 += l * l; }
    const m = s / 1024; return Math.sqrt(Math.max(0, s2 / 1024 - m * m)) < 2.5;
  }

  const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];
  const OSM_CACHE = 'driftbuddy-osm-v1';
  async function fetchOsm(b) {
    const q = F.buildOverpassQuery(b), body = 'data=' + encodeURIComponent(q);
    if (useProxy) {
      const r = await fetch('proxy/overpass', { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!r.ok) throw new Error('Overpass HTTP ' + r.status);
      return F.parseOsm(await r.json());
    }
    // hosted: keep answers for a day in the browser cache, so re-running the same area does not hit Overpass again
    const key = 'https://driftbuddy.cache/osm?' + encodeURIComponent(q);
    const store = window.caches ? await caches.open(OSM_CACHE).catch(() => null) : null;
    if (store) {
      const hit = await store.match(key).catch(() => null);
      if (hit && Date.now() - +hit.headers.get('x-saved') < 864e5) return F.parseOsm(await hit.json());
    }
    let err = new Error('Overpass unreachable');
    for (let attempt = 0; attempt < OVERPASS.length * 2; attempt++) {
      if (attempt === OVERPASS.length) await new Promise(r => setTimeout(r, 4000)); // public servers are often briefly overloaded
      try {
        const r = await fetch(OVERPASS[attempt % OVERPASS.length], { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
        if (!r.ok) throw new Error('Overpass HTTP ' + r.status);
        const text = await r.text();
        // Overpass reports overload/timeouts as an HTML page with status 200
        if (text.trimStart()[0] !== '{') throw new Error('Overpass busy');
        const json = JSON.parse(text);
        if (store) store.put(key, new Response(text, { headers: { 'content-type': 'application/json', 'x-saved': String(Date.now()) } })).catch(() => {});
        return F.parseOsm(json);
      } catch (e) { err = e; }
    }
    throw err;
  }

  // ---------- run ----------
  // Big areas are searched in parts (CHUNK_TILES x CHUNK_TILES tiles incl. a 1-tile margin = 4096 px,
  // small enough for phone browsers' canvas limits). Each part's pixel classification is kept,
  // bit-packed, so changing the sizes re-filters everything without downloading again.
  const tick = () => new Promise(r => setTimeout(r, 20));
  let stopRequested = false, filterToken = 0, filtering = Promise.resolve();
  const setGo = () => {
    $('goBtn').textContent = busy ? 'Stop' : 'Find paved areas';
    $('goBtn').classList.toggle('stop', busy);
  };
  const sizes = () => ({ minArea: Math.max(50, +$('minArea').value || 0), minWidth: Math.max(3, +$('minWidth').value || 0) });

  $('goBtn').onclick = async () => {
    if (busy) { stopRequested = true; status('Stopping after this part…'); return; }
    if (!bbox) return;
    busy = true; stopRequested = false; setGo();
    const t0 = performance.now();
    const run = { parts: [], warnings: [], failedTiles: 0, blankTiles: 0, totalTiles: 0, osmFailed: 0, stopped: false,
      useImg: $('useImg').checked, useOsm: $('useOsm').checked, snow: $('snow').checked, src: $('imgSrc').value };
    lastRun = run; results = []; render();
    try {
      useProxy = await detectProxy();
      const z = +$('detail').value, chunks = F.planChunks(bbox, z, CHUNK_TILES, 1), N = chunks.length;
      run.total = N;
      const getOsm = c => run.useOsm ? fetchOsm(c.bbox).catch(e => e) : Promise.resolve(null);
      let osmNext = getOsm(chunks[0]);
      for (let i = 0; i < N; i++) {
        if (stopRequested) { run.stopped = true; break; }
        const c = chunks[i], part = (f, what) => status(`${N > 1 ? `Part ${i + 1} of ${N}: ` : ''}${what}`, (i + f) / N);
        part(0.02, 'loading OpenStreetMap parking lots, roads and buildings…');
        let osm = await osmNext;
        osmNext = i + 1 < N ? getOsm(chunks[i + 1]) : null; // next part's OSM loads while this part's imagery downloads
        if (osm instanceof Error) { run.osmFailed++; run.osmError = osm.message; osm = null; }
        const g = F.planGrid(c.bbox, z, 2);
        let rgba = null;
        if (run.useImg) {
          const m = await buildMosaic(g, run.src, f => part(0.05 + f * 0.85, `downloading imagery ${Math.round(f * 100)}% (${g.tiles.length} tiles)…`));
          rgba = m.rgba; run.failedTiles += m.failed; run.blankTiles += m.blank; run.totalTiles += g.tiles.length;
        }
        part(0.92, 'analysing…'); await tick();
        const out = F.analyze({ rgba, grid: g, osm, ...sizes(), params: { includeSnow: run.snow, useImagery: !!rgba, useOsm: run.useOsm, wbFallback: run.wb } });
        // remember the colour balance of the part with the most known pavement, for parts that have little (fields, forest)
        if (rgba && out.wb.refs > (run.wbRefs || 0)) { run.wb = Array.from(out.wb); run.wbRefs = out.wb.refs; }
        rgba = null;
        const p = { key: c.key, core: c.core, g, results: out.results, final: F.packBits(out.masks.final), block: F.packBits(out.masks.block) };
        if (run.useImg) p.pre = { paved: F.packBits(out.masks.paved), nodata: F.packBits(out.masks.nodata), wb: Array.from(out.wb) };
        // OSM answers stay in the browser/server cache; keep them in memory only where there is no cache
        if (osm && !useProxy && !window.caches) p.osm = osm;
        run.parts.push(p);
        results = F.mergeResults(run.parts);
        render();
        if (i === 0) $('resSec').scrollIntoView({ block: 'start', behavior: 'smooth' });
        await tick();
      }
      finishStatus(run, (performance.now() - t0) / 1000);
    } catch (e) {
      status('Error: ' + e.message); console.error(e);
    } finally {
      busy = false; setGo(); updateAreaInfo();
    }
  };

  function finishStatus(run, secs) {
    const w = [];
    if (run.stopped) w.push(`Stopped after ${run.parts.length} of ${run.total} parts.`);
    if (run.osmFailed) w.push(`OpenStreetMap data could not be loaded for ${run.osmFailed} part(s), so roads and buildings are not masked out there (${run.osmError}).`);
    if (run.failedTiles) w.push(`${run.failedTiles} image tiles failed to download.`);
    if (run.blankTiles > run.totalTiles * 0.3) w.push(`${run.blankTiles} tiles had no imagery at this detail level. Try another source or detail.`);
    const g = run.parts[0] && run.parts[0].g;
    status(`Done${secs != null ? ` in ${secs < 90 ? Math.round(secs) + ' s' : Math.round(secs / 60) + ' min'}` : ''}` +
      (g ? `, ${g.res.toFixed(1)} m per pixel` : '') + (run.total > 1 ? `, ${run.parts.length} parts` : '') + '. ' + w.join(' '));
  }

  async function rerunFilter() {
    const run = lastRun; if (!run || !run.parts.length) return;
    const token = ++filterToken, N = run.parts.length;
    for (let i = 0; i < N; i++) {
      const p = run.parts[i];
      if (N > 1) { status(`Re-filtering part ${i + 1} of ${N}…`, i / N); await tick(); }
      if (token !== filterToken || lastRun !== run) return; // a newer filter or search took over
      let osm = p.osm || null;
      if (!osm && run.useOsm) osm = await fetchOsm(p.g.bbox).catch(() => null);
      const pre = p.pre && { paved: F.unpackBits(p.pre.paved), nodata: F.unpackBits(p.pre.nodata), wb: p.pre.wb };
      const out = F.analyze({ grid: p.g, osm, pre, ...sizes(), params: { includeSnow: run.snow, useImagery: !!pre, useOsm: run.useOsm } });
      p.results = out.results; p.final = F.packBits(out.masks.final);
    }
    if (token !== filterToken) return;
    results = F.mergeResults(run.parts);
    render();
    if (!busy) finishStatus(run);
  }
  const refilter = () => { if (lastRun && !busy) filtering = rerunFilter(); };
  ['minArea', 'minWidth'].forEach(id => $(id).addEventListener('change', refilter));
  $('snow').addEventListener('change', () => { if (lastRun && !busy) status('Press "Find paved areas" again to apply the snow setting.'); });

  // ---------- render ----------
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LABEL = { 'imagery+osm': 'Image + OSM parking', imagery: 'Image only', osm: 'OSM only' };
  let layers = [];
  function render() {
    resultLayer.clearLayers(); layers = [];
    if (maskOverlay) { maskOverlay.remove(); maskOverlay = null; $('maskBtn').classList.remove('on'); }
    $('resSec').hidden = false;
    $('resTitle').textContent = results.length ? `${results.length} areas found${busy ? ' so far' : ''}` : busy ? 'Searching…' : 'No areas match these sizes';
    if (results.length > MAX_LIST) $('resTitle').textContent += `, best ${MAX_LIST} listed`;
    const ul = $('results'); ul.innerHTML = '';
    results.forEach((r, i) => {
      if (i >= MAX_LIST) return;
      const c = COLORS[r.source];
      const poly = L.polygon(r.outline, { color: c, weight: 2, fillOpacity: 0.18 });
      const circ = L.circle(r.center, { radius: r.clearWidth / 2, color: '#fff', weight: 1.5, dashArray: '5 5', fill: false, interactive: false });
      const grp = L.featureGroup([poly, circ]).addTo(resultLayer);
      poly.bindTooltip(`#${r.rank} · ${r.area.toLocaleString('en')} m² · ${r.clearWidth} m clear`);
      poly.on('click', () => select(i));
      layers.push(grp);
      const [la, lo] = r.center;
      const li = document.createElement('li');
      li.style.setProperty('--c', c);
      li.innerHTML = `<div class="rt"><span>#${r.rank} ${esc(r.name || LABEL[r.source])}</span><span>${r.area.toLocaleString('en')} m²</span></div>
        <div class="rm">${r.clearWidth} m clear circle · ${LABEL[r.source]} · ${r.confidence} confidence</div>
        ${r.notes.length ? `<div class="rm">${r.notes.map(esc).join(' · ')}</div>` : ''}
        <div class="rm"><a href="https://www.google.com/maps/search/?api=1&query=${la.toFixed(6)},${lo.toFixed(6)}" target="_blank" rel="noopener">Google Maps</a> ·
        <a href="https://www.openstreetmap.org/?mlat=${la.toFixed(6)}&mlon=${lo.toFixed(6)}#map=18/${la.toFixed(6)}/${lo.toFixed(6)}" target="_blank" rel="noopener">OSM</a> ·
        ${la.toFixed(5)}, ${lo.toFixed(5)}</div>`;
      li.onclick = ev => { if (ev.target.tagName !== 'A') select(i); };
      ul.appendChild(li);
    });
  }
  function select(i) {
    [...$('results').children].forEach((li, k) => li.classList.toggle('sel', k === i));
    map.fitBounds(layers[i].getBounds(), { maxZoom: 18, padding: [40, 40] });
    $('results').children[i].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  $('maskBtn').onclick = () => {
    if (!lastRun || !lastRun.parts.length) return;
    if (maskOverlay) { maskOverlay.remove(); maskOverlay = null; $('maskBtn').classList.remove('on'); return; }
    maskOverlay = L.layerGroup().addTo(map);
    for (const p of lastRun.parts) {
      const g = p.g, fin = F.unpackBits(p.final), blk = F.unpackBits(p.block), pav = p.pre ? F.unpackBits(p.pre.paved) : null;
      // draw only this part's core, so neighbouring parts do not overlap
      const [i0, j0] = g.fromLatLng(p.core.n, p.core.w).map(v => Math.max(0, Math.floor(v)));
      const [i1, j1] = g.fromLatLng(p.core.s, p.core.e).map((v, k) => Math.min(k ? g.gh : g.gw, Math.ceil(v)));
      const cw = i1 - i0, ch = j1 - j0; if (cw <= 0 || ch <= 0) continue;
      const cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
      const ctx = cv.getContext('2d'), img = ctx.createImageData(cw, ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const q = (y + j0) * g.gw + x + i0, k = (y * cw + x) * 4;
        if (fin[q]) { img.data[k] = 255; img.data[k + 1] = 210; img.data[k + 2] = 31; img.data[k + 3] = 150; }
        else if (pav && pav[q]) { img.data[k] = 76; img.data[k + 1] = 201; img.data[k + 2] = 240; img.data[k + 3] = 90; }
        else if (blk[q]) { img.data[k] = 255; img.data[k + 1] = 80; img.data[k + 2] = 80; img.data[k + 3] = 60; }
      }
      ctx.putImageData(img, 0, 0);
      L.imageOverlay(cv.toDataURL(), [g.cornerToLatLng(i0, j0), g.cornerToLatLng(i1, j1)], { interactive: false }).addTo(maskOverlay);
    }
    $('maskBtn').classList.add('on');
    status('Blue = grey surface pixels, yellow = kept after size/width filter, red = roads/buildings/water from OSM.');
  };

  $('exportBtn').onclick = () => {
    const blob = new Blob([JSON.stringify(F.toGeoJSON(results), null, 1)], { type: 'application/geo+json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'drift-buddy-results.geojson';
    document.body.appendChild(a); a.click(); a.remove();
  };

  // for automated tests
  window.DriftBuddy = { setBbox, set chunkTiles(v) { CHUNK_TILES = v; updateAreaInfo(); }, get results() { return results; }, get busy() { return busy; }, get filtering() { return filtering; }, get lastRun() { return lastRun; }, map };
}
