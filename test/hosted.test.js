// Hosted mode (GitHub Pages): the page is served as plain static files, with no serve.py proxy,
// so it must fetch tiles, Overpass and Nominatim directly. Those hosts are intercepted and answered
// with the synthetic scene (the cloud sandbox has no internet).
let pw; try { pw = require('playwright-core'); } catch (e) { pw = require('playwright'); }
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const S = require('./scene.js');

(async () => {
  const root = path.join(__dirname, '..');
  const srv = spawn('python3', ['-m', 'http.server', '8798', '--bind', '127.0.0.1', '--directory', root], { stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  const chrome = ['/usr/bin/google-chrome', '/opt/pw-browsers/chromium'].find(p => fs.existsSync(p));
  const browser = await pw.chromium.launch({ executablePath: chrome, args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let tileHits = 0, osmHits = 0, proxyHits = 0, geoHits = 0;
  // 127.0.0.1 counts as local, so pretend to be a hosted origin by refusing the proxy ping like GitHub Pages would (404)
  await page.route('**/proxy/**', route => { proxyHits++; route.fulfill({ status: 404, body: 'not found' }); });
  await page.route(/arcgisonline/, route => {
    const m = route.request().url().match(/tile\/(\d+)\/(\d+)\/(\d+)$/);
    tileHits++;
    route.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: S.png(S.renderTile(+m[1], +m[3], +m[2]), 256, 256) });
  });
  let overpassFailOnce = true;
  await page.route(/overpass/, route => {
    osmHits++;
    // first answer is the "server busy" HTML page Overpass sends with status 200: must be retried, not parsed
    if (overpassFailOnce) { overpassFailOnce = false; return route.fulfill({ status: 200, contentType: 'text/html', headers: { 'access-control-allow-origin': '*' }, body: '<?xml version="1.0"?><html>busy</html>' }); }
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(S.osmJson()) });
  });
  await page.route(/nominatim/, route => {
    geoHits++;
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify([{ lat: String(S.CENTER[0]), lon: String(S.CENTER[1]), display_name: 'Testville, Harju, Estonia' }]) });
  });
  await page.route(/maaamet|tile\.openstreetmap|googleapis|gstatic/, route => route.abort());

  await page.goto('http://127.0.0.1:8798/');
  let ok = true;
  const check = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); ok = ok && c; };

  // place search sets a search area around the place
  await page.fill('#place', 'Testville'); await page.click('#placeBtn');
  await page.waitForFunction(() => /km²/.test(document.getElementById('area').textContent));
  check(geoHits === 1, 'place search asks Nominatim once');
  check(/2\.50 × 2\.50 km/.test(await page.textContent('#area')), 'place search sets a 2.5 km area: ' + await page.textContent('#area'));

  // run on the synthetic scene
  await page.evaluate(([b, c]) => { DriftBuddy.map.setView(c, 16); DriftBuddy.setBbox(b); }, [S.BBOX, S.CENTER]);
  await page.fill('#minArea', '1000'); await page.fill('#minWidth', '25');
  await page.click('#goBtn');
  await page.waitForFunction(() => !DriftBuddy.busy && DriftBuddy.results.length > 0, null, { timeout: 90000 });
  const res = await page.evaluate(() => DriftBuddy.results.map(r => r.source));
  console.log('results', res, 'tiles', tileHits, 'overpass', osmHits, 'proxy', proxyHits);
  check(res.length === 3 && res[0] === 'imagery+osm', '3 results, best confirmed by imagery + OSM, fetched directly');
  check(tileHits > 0 && osmHits === 2, 'tiles and Overpass fetched from the public servers, busy answer retried');
  await page.screenshot({ path: path.join(__dirname, 'hosted.png') });

  // second run on the same area uses the browser's Overpass cache
  await page.click('#goBtn');
  await page.waitForFunction(() => !DriftBuddy.busy, null, { timeout: 90000 });
  check(osmHits === 2, 'second run reuses cached OpenStreetMap data');

  // big-area mode: tiny parts force the scene across part edges; same 3 areas, each once
  await page.evaluate(() => { DriftBuddy.chunkTiles = 3; });
  const info = await page.textContent('#area');
  check(/searched in 16 parts/.test(info), 'area info shows the parts: ' + info);
  await page.click('#goBtn');
  await page.waitForFunction(() => DriftBuddy.busy && /Stop/.test(document.getElementById('goBtn').textContent));
  await page.waitForFunction(() => !DriftBuddy.busy, null, { timeout: 120000 });
  const multi = await page.evaluate(() => DriftBuddy.results.map(r => r.source));
  check(JSON.stringify(multi) === JSON.stringify(res), 'searched in 16 parts: same results ' + multi + ' / ' + await page.textContent('#status'));
  await page.fill('#minWidth', '60'); await page.dispatchEvent('#minWidth', 'change');
  await page.evaluate(() => DriftBuddy.filtering);
  check(await page.evaluate(() => DriftBuddy.results.length) === 2, 'raising min width re-filters all parts without downloading');
  await page.click('#maskBtn');
  await page.screenshot({ path: path.join(__dirname, 'hosted-parts.png') });
  await page.click('#maskBtn');
  // stop part-way keeps what was found
  await page.click('#goBtn');
  await page.waitForFunction(() => /Part 3 of/.test(document.getElementById('status').textContent));
  await page.click('#goBtn');
  await page.waitForFunction(() => !DriftBuddy.busy, null, { timeout: 60000 });
  check(/Stopped after \d+ of 16 parts/.test(await page.textContent('#status')), 'Stop: ' + await page.textContent('#status'));
  await page.evaluate(() => { DriftBuddy.chunkTiles = 16; });
  await page.fill('#minWidth', '25');

  // share link round trip
  await page.click('#shareBtn');
  const link = await page.evaluate(() => location.href);
  check(/#.*b=59\.39/.test(link) && /a=1000/.test(link), 'share link holds area and sizes: ' + link);
  const p2 = await ctx.newPage();
  await p2.goto(link);
  await p2.waitForFunction(() => /km²/.test(document.getElementById('area').textContent));
  check(await p2.inputValue('#minArea') === '1000' && !(await p2.isDisabled('#goBtn')), 'opening the link restores the search');
  await p2.close();

  // touch drawing
  await page.click('#drawBtn');
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
  await touch('touchStart', 700, 300);
  for (let i = 1; i <= 5; i++) await touch('touchMove', 700 + i * 40, 300 + i * 30);
  await touch('touchEnd');
  await page.waitForTimeout(200);
  const area = await page.textContent('#area');
  check(/0\.\d\d × 0\.\d\d km/.test(area) && !(await page.evaluate(() => document.body.classList.contains('drawing'))), 'rectangle drawn by touch: ' + area);

  check(errors.length === 0, 'no page errors ' + errors.join('; '));
  await browser.close(); srv.kill();
  process.exit(ok ? 0 : 1);
})();
