/* Drift Buddy UI: map, area selection, fetching tiles + OSM, running DriftFinder.analyze */
{
  const F = window.DriftFinder;
  const $ = id => document.getElementById(id);
  const MAX_TILES = 900;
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
    const k = bboxKm2(bbox), g = F.planGrid(bbox, +$('detail').value, 2);
    const too = g.tiles.length > MAX_TILES;
    $('area').innerHTML = `${k.w.toFixed(2)} × ${k.h.toFixed(2)} km (${k.a.toFixed(2)} km²), ${g.tiles.length} image tiles` +
      (too ? `<br><span class="warn">Too large for this detail level (max ${MAX_TILES} tiles). Pick a smaller area or "Fast".</span>` : '');
    $('area').classList.toggle('warn', false);
    $('goBtn').disabled = too || busy;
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
  for (const id of ['minArea', 'minWidth', 'imgSrc', 'useImg', 'useOsm', 'snow']) $(id).addEventListener('change', save);
  $('presets').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    $('minArea').value = b.dataset.a; $('minWidth').value = b.dataset.w; save();
    if (lastRun) rerunFilter();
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
  const tick = () => new Promise(r => setTimeout(r, 20));

  $('goBtn').onclick = async () => {
    if (!bbox || busy) return;
    busy = true; $('goBtn').disabled = true;
    const warnings = [];
    try {
      useProxy = await detectProxy();
      const g = F.planGrid(bbox, +$('detail').value, 2);
      const useImg = $('useImg').checked, useOsm = $('useOsm').checked;
      let osm = null, rgba = null;
      if (useOsm) {
        status('Loading OpenStreetMap parking lots, roads and buildings…', 0.02);
        try { osm = await fetchOsm(bbox); }
        catch (e) { warnings.push('OpenStreetMap data could not be loaded, so roads and buildings are not masked out (' + e.message + ').'); }
      }
      if (useImg) {
        const m = await buildMosaic(g, $('imgSrc').value, f => status(`Downloading imagery ${Math.round(f * 100)}% (${g.tiles.length} tiles)…`, 0.05 + f * 0.75));
        rgba = m.rgba;
        if (m.failed) warnings.push(`${m.failed} image tiles failed to download.`);
        if (m.blank > g.tiles.length * 0.3) warnings.push(`${m.blank} tiles had no imagery at this detail level. Try another source or detail.`);
      }
      status('Analysing image…', 0.85); await tick();
      lastRun = { g, rgba, osm, warnings };
      rerunFilter();
      $('resSec').scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (e) {
      status('Error: ' + e.message); console.error(e);
    } finally {
      busy = false; updateAreaInfo();
    }
  };

  function rerunFilter() {
    const { g, rgba, osm, warnings } = lastRun;
    const t0 = performance.now();
    const out = F.analyze({
      rgba, grid: g, osm,
      minArea: Math.max(50, +$('minArea').value || 0), minWidth: Math.max(3, +$('minWidth').value || 0),
      params: { includeSnow: $('snow').checked, useImagery: !!rgba, useOsm: $('useOsm').checked },
    });
    lastRun.out = out;
    results = out.results;
    render(out);
    status(`Done in ${((performance.now() - t0) / 1000).toFixed(1)} s analysis, ${g.res.toFixed(1)} m per pixel. ${warnings.join(' ')}`);
  }
  ['minArea', 'minWidth', 'snow'].forEach(id => $(id).addEventListener('change', () => { if (lastRun && !busy) rerunFilter(); }));

  // ---------- render ----------
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LABEL = { 'imagery+osm': 'Image + OSM parking', imagery: 'Image only', osm: 'OSM only' };
  let layers = [];
  function render(out) {
    resultLayer.clearLayers(); layers = [];
    if (maskOverlay) { maskOverlay.remove(); maskOverlay = null; $('maskBtn').classList.remove('on'); }
    $('resSec').hidden = false;
    $('resTitle').textContent = results.length ? `${results.length} areas found` : 'No areas match these sizes';
    const ul = $('results'); ul.innerHTML = '';
    results.forEach((r, i) => {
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
    if (!lastRun || !lastRun.out) return;
    if (maskOverlay) { maskOverlay.remove(); maskOverlay = null; $('maskBtn').classList.remove('on'); return; }
    const { g } = lastRun, m = lastRun.out.masks;
    const cv = document.createElement('canvas'); cv.width = g.gw; cv.height = g.gh;
    const ctx = cv.getContext('2d'), img = ctx.createImageData(g.gw, g.gh);
    for (let q = 0; q < g.gw * g.gh; q++) {
      const k = q * 4;
      if (m.final[q]) { img.data[k] = 255; img.data[k + 1] = 210; img.data[k + 2] = 31; img.data[k + 3] = 150; }
      else if (m.paved[q]) { img.data[k] = 76; img.data[k + 1] = 201; img.data[k + 2] = 240; img.data[k + 3] = 90; }
      else if (m.block[q]) { img.data[k] = 255; img.data[k + 1] = 80; img.data[k + 2] = 80; img.data[k + 3] = 60; }
    }
    ctx.putImageData(img, 0, 0);
    const nw = g.cornerToLatLng(0, 0), se = g.cornerToLatLng(g.gw, g.gh);
    maskOverlay = L.imageOverlay(cv.toDataURL(), [nw, se], { opacity: 1, interactive: false }).addTo(map);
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
  window.DriftBuddy = { setBbox, get results() { return results; }, get busy() { return busy; }, get lastRun() { return lastRun; }, map };
}
