#!/usr/bin/env python3
"""Drift Buddy local server (Python 3 standard library only).

Serves the finder page and proxies imagery tiles and OpenStreetMap (Overpass)
requests so the browser never hits CORS limits. Tiles are cached in ./cache.

    python serve.py            # opens http://localhost:8765
    python serve.py --port 9000 --no-browser
"""
import argparse, hashlib, os, re, sys, threading, time, urllib.request, urllib.error, webbrowser
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, "cache")
UA = "DriftBuddy/1.0 (personal paved-area finder)"

TILE_SOURCES = {
    # Esri World Imagery (global)
    "esri": lambda z, x, y: f"https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    # Maa-amet (Estonian Land Board) orthophoto, TMS row order
    "maaamet": lambda z, x, y: f"https://tiles.maaamet.ee/tm/tms/1.0.0/foto@GMC/{z}/{x}/{(1 << z) - 1 - y}.jpg",
}
OVERPASS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter"]


def fetch(url, data=None, timeout=60):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    if data is not None:
        req.add_header("Content-Type", "application/x-www-form-urlencoded")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.status, r.headers.get("Content-Type", "application/octet-stream"), r.read()


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=HERE, **kw)

    def log_message(self, fmt, *args):
        if "/proxy/tile/" not in (args[0] if args else ""):
            sys.stderr.write("%s\n" % (fmt % args))

    def end_headers(self):
        # the app's own files: always revalidate, so an updated app.js/finder.js is picked up
        if not self.path.startswith("/proxy/"):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_bytes(self, code, ctype, body, cache=False):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "max-age=86400" if cache else "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/proxy/ping":
            return self.send_bytes(200, "text/plain", b"ok")
        m = re.fullmatch(r"/proxy/tile/(\w+)/(\d+)/(\d+)/(\d+)", self.path)
        if m:
            src, z, x, y = m.group(1), *map(int, m.groups()[1:])
            if src not in TILE_SOURCES or z > 20:
                return self.send_bytes(404, "text/plain", b"unknown source")
            path = os.path.join(CACHE, src, str(z), str(x), f"{y}.img")
            if os.path.exists(path):
                with open(path, "rb") as f:
                    return self.send_bytes(200, "image/jpeg", f.read(), cache=True)
            try:
                code, ctype, body = fetch(TILE_SOURCES[src](z, x, y), timeout=30)
            except urllib.error.HTTPError as e:
                return self.send_bytes(e.code, "text/plain", b"upstream error")
            except Exception as e:  # network down etc.
                return self.send_bytes(502, "text/plain", str(e).encode())
            if code == 200 and ctype.startswith("image/"):
                os.makedirs(os.path.dirname(path), exist_ok=True)
                with open(path, "wb") as f:
                    f.write(body)
            return self.send_bytes(code, ctype, body, cache=True)
        return super().do_GET()

    def do_POST(self):
        if self.path != "/proxy/overpass":
            return self.send_bytes(404, "text/plain", b"not found")
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        key = hashlib.sha1(body).hexdigest()
        path = os.path.join(CACHE, "overpass", key + ".json")
        if os.path.exists(path):
            with open(path, "rb") as f:
                return self.send_bytes(200, "application/json", f.read())
        last = b"overpass unreachable"
        for attempt, url in enumerate(OVERPASS * 2):  # public servers are often briefly overloaded
            if attempt == len(OVERPASS):
                time.sleep(4)
            try:
                code, ctype, data = fetch(url, data=body, timeout=120)
                # Overpass reports overload/timeouts as an XML/HTML page with status 200: never cache those
                if code == 200 and data.lstrip()[:1] != b"{":
                    last = data[:300]
                    continue
                if code == 200:
                    os.makedirs(os.path.dirname(path), exist_ok=True)
                    with open(path, "wb") as f:
                        f.write(data)
                    return self.send_bytes(200, "application/json", data)
            except Exception as e:
                last = str(e).encode()
        return self.send_bytes(502, "text/plain", last)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://localhost:{args.port}/"
    print(f"Drift Buddy running at {url}  (Ctrl+C to stop)")
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
