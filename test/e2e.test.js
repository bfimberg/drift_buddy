// End-to-end: real page in headless Chrome, served by serve.py; tiles + Overpass are
// intercepted and answered with the synthetic scene (the cloud sandbox has no internet).
let pw; try { pw = require('playwright-core'); } catch (e) { pw = require('playwright'); }
const { chromium } = pw;
const { spawn } = require('child_process');
const path = require('path');
const S = require('./scene.js');

(async () => {
  const srv = spawn('python3', [path.join(__dirname, '../serve.py'), '--port', '8799', '--no-browser']);
  await new Promise(r => setTimeout(r, 800));
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let tileHits = 0, osmHits = 0;
  await page.route('**/proxy/tile/**', route => {
    const [z, x, y] = route.request().url().split('/').slice(-3).map(Number);
    tileHits++;
    route.fulfill({ status: 200, contentType: 'image/png', body: S.png(S.renderTile(z, x, y), 256, 256) });
  });
  await page.route('**/proxy/overpass', route => { osmHits++; route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(S.osmJson()) }); });
  // display layers: serve the synthetic scene for Esri tiles so the screenshot means something
  await page.route(/arcgisonline|maaamet|openstreetmap|googleapis|gstatic/, route => {
    const u = route.request().url(), m = u.match(/tile\/(\d+)\/(\d+)\/(\d+)$/);
    if (m) return route.fulfill({ status: 200, contentType: 'image/png', body: S.png(S.renderTile(+m[1], +m[3], +m[2]), 256, 256) });
    route.abort();
  });

  await page.goto('http://localhost:8799/');
  await page.evaluate(([b, c]) => { DriftBuddy.map.setView(c, 16); DriftBuddy.setBbox(b); }, [S.BBOX, S.CENTER]);
  await page.fill('#minArea', '1000'); await page.fill('#minWidth', '25');
  await page.click('#goBtn');
  await page.waitForFunction(() => !DriftBuddy.busy && DriftBuddy.results.length > 0, null, { timeout: 60000 });
  const res = await page.evaluate(() => DriftBuddy.results.map(r => ({ s: r.source, a: r.area, w: r.clearWidth })));
  console.log('results', res, 'tiles', tileHits, 'overpass', osmHits);
  console.log('status:', await page.textContent('#status'));
  await page.click('#maskBtn');
  await page.screenshot({ path: path.join(__dirname, 'e2e-mask.png') });
  await page.click('#maskBtn');
  await page.click('#results li:first-child');
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(__dirname, 'e2e.png') });

  // change size -> rerun filter without refetch
  await page.fill('#minWidth', '60'); await page.dispatchEvent('#minWidth', 'change');
  await page.evaluate(() => DriftBuddy.filtering);
  const res2 = await page.evaluate(() => DriftBuddy.results.length);

  // draw a rectangle with the mouse
  await page.click('#drawBtn');
  await page.mouse.move(700, 300); await page.mouse.down(); await page.mouse.move(900, 500, { steps: 5 }); await page.mouse.up();
  const area = await page.textContent('#area');

  let ok = true;
  const check = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); ok = ok && c; };
  check(res.length === 3, '3 results from synthetic scene');
  check(res[0].s === 'imagery+osm', 'best result confirmed by imagery and OSM');
  check(res2 === 2, 'raising min width to 60 m drops lot B (got ' + res2 + ')');
  check(/km²/.test(area), 'drawn rectangle sets area: ' + area);
  check(errors.length === 0, 'no page errors ' + errors.join('; '));
  await browser.close(); srv.kill();
  process.exit(ok ? 0 : 1);
})();
