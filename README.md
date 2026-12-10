# Drift Buddy – paved area finder

Finds parking lots and other large paved areas in satellite/aerial images, so you can
look for safe, empty spots to practise winter car control.

## Open it in the browser (no install)

The finder is a static web page that runs entirely in your browser: it fetches satellite tiles,
OpenStreetMap data (Overpass) and place search (Nominatim) directly, so it can be hosted on
GitHub Pages. After this repo's *Deploy to GitHub Pages* workflow has run, open:

**https://bfimberg.github.io/drift_buddy/**

One-time setup: repo **Settings > Pages > Build and deployment > Source: GitHub Actions**.
(GitHub Pages for a private repository needs a paid GitHub plan; otherwise make the repo public.)
Every push to `main` then redeploys the site.

## Run it locally (optional)

Optional: the local server caches tiles and OSM answers on disk, which is handy for repeated
searches of big areas. You need Python 3 (any recent version, nothing to install).

```
cd Drift_buddy
py serve.py              # macOS/Linux: python3 serve.py
```

Your browser opens http://localhost:8765. Keep the terminal window open while you use it.
Tiles are cached in `cache/`.

## Use it

1. **Search area**: type a town or address and press *Go*, or press *Near me*; this sets a
   square search area around it (5 km, 2.5 km or 1.2 km wide depending on detail). Or press
   *Draw rectangle* and drag a box (works with a finger on phones), or *Use visible map*. Pick the image detail: *Normal* (1.2 m pixels) is a good
   default; *Fast* for big areas, *Fine* for small ones.
2. **How big**: *Min area* in m² and *Min clear width* in metres. Clear width is the
   diameter of the biggest open circle that fits inside the space, so long narrow strips
   and roads are skipped. Presets: 1500 m²/30 m, 3000 m²/40 m, 8000 m²/70 m.
   Changing sizes after a search re-filters instantly, without downloading again.
3. **Sources**: Esri World Imagery (worldwide) or the Estonian Maa-amet orthophoto.
   OpenStreetMap is used to add mapped parking lots and to mask out roads, buildings, water, the sea,
   airports (aprons, runways, taxiways) and military land.
4. Press **Find paved areas**. Results are listed best first and drawn on the map:
   - yellow = seen in the image *and* mapped as parking in OSM (most reliable)
   - blue = seen in the image only (could also be a flat roof, sports court, yard)
   - pink = OSM parking the image did not confirm (trees, shadow, gravel, snow)
   - dashed white circle = the largest clear circle found inside the area
   Click a result to zoom to it; *Show detected pixels* shows what the image analysis saw;
   *Export GeoJSON* saves outlines and best spots (opens in Google Earth, QGIS, geojson.io).
   *Copy link* copies a link that opens the same search area and sizes, to share or bookmark.

## How it works

`finder.js` (no dependencies) does the analysis in the browser:
the image is first white-balanced so that known pavement (OSM road centre lines and parking) is
neutral grey, because aerial photos often have a warm/green cast; then grey/low-saturation,
non-green, smooth pixels are marked as paved. Inside OSM surface-parking polygons the image only
vetoes vegetation, water and deep shadow, so lots full of parked cars in the summer photo still count; parked cars and markings
are filled in with a 5 m morphological closing; OSM roads, buildings, rail and water are
removed; a morphological opening with your minimum width removes anything narrower; the
remaining connected regions are measured (area and largest inscribed circle via an exact
distance transform) and matched with OSM `amenity=parking` polygons. Underground,
multi-storey and rooftop parking is ignored.

## Tests

No Node.js needed: with `py serve.py` running, open http://localhost:8765/test/ to run the unit tests.

With Node.js:

```
npm install            # only for the browser test (playwright-core)
node test/unit.test.js
node test/e2e.test.js  # needs Google Chrome at /usr/bin/google-chrome
node test/hosted.test.js  # hosted (GitHub Pages) mode: no proxy, direct fetches, place search, touch drawing
```

### Tested on real imagery (Dec 2026)

- Ülemiste, Tallinn, Esri imagery: 14 of 15 mapped lots confirmed by the image; the airport apron
  next door was a false positive until airports were masked.
- Rocca al Mare, Tallinn, Maa-amet orthophoto: 13 lots confirmed; the shallow sea bay was a false
  positive until the OSM coastline was used; a gravel lot is correctly left unconfirmed (pink).

The tests use a synthetic scene (lot with parked cars, unmapped concrete pad, a road, a grey
roof, a tree-covered OSM lot, a lake, a too-small pad) and check that exactly the three
right areas are found.

## Notes

- Free data: Esri World Imagery and Maa-amet orthophotos are free for this kind of
  personal, non-commercial viewing; OSM data © OpenStreetMap contributors (ODbL).
  Please keep searches reasonable in size so the free servers are not hammered.
- Imagery is usually summer photos. A lot that looks empty may be full of cars, kerbs,
  islands or light poles in reality. Always check in person and get the owner's permission.
