"""Miniaturas dos logos e posters VOD para a TV Samsung Orsay.

Os logos originais podem ter ~3500x3300 px e 1,7 MB; a TV levava segundos para baixar e
decodificar cada um e ainda reduzia com serrilhado. Aqui cada imagem e reduzida uma
unica vez (LANCZOS), no tamanho exato pedido, e guardada em disco.

O provedor CDNTV tambem serve versoes pre-reduzidas (_200_200 para logos e _240_340 para
posters), que baixamos primeiro (com fallback para o original) para acelerar o cache.

  GET  /thumb/<L>x<A>/<caminho>?<query>
       ex.: /thumb/40x40/logo/123.png
            /thumb/120x170/images/Filme.2020_poster.jpg
  POST /thumb/prewarm  corpo: {"sizes": ["40x40", "72x72"], "paths": ["/logo/1.png", ...]}
"""
import hashlib
import io
import json
import os
import queue
import re
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageOps

import vodmux

ORIGIN = os.environ.get("PROVIDER_ORIGIN", "https://tv.playchannel.com.br").rstrip("/")
CACHE = os.environ.get("CACHE_DIR", "/cache")
ALLOWED_SIZES = {(40, 40), (72, 72), (96, 96), (120, 170), (200, 284)}
PATH_RE = re.compile(r"^/(logo|theme|images)/[A-Za-z0-9._%+/-]+\.(png|jpg|jpeg)$", re.I)

os.makedirs(CACHE, exist_ok=True)
locks = {}
locks_guard = threading.Lock()
work = queue.Queue()


def is_poster(path):
    return path.startswith("/images/")


def cache_file(path, w, h):
    ext = "jpg" if is_poster(path) else "png"
    key = ORIGIN + "|" + path
    return os.path.join(CACHE, "%dx%d_%s.%s" % (w, h, hashlib.sha1(key.encode()).hexdigest(), ext))


def fetch_source(path):
    # Garante percent-encoding seguro mesmo se o path vier parcialmente codificado
    safe_path = urllib.parse.quote(urllib.parse.unquote(path), safe="/._-")
    candidates = []
    if path.startswith("/logo/"):
        candidates.append(ORIGIN + safe_path + "_200_200?apptype=app")
    elif path.startswith("/images/"):
        candidates.append(ORIGIN + safe_path + "_240_340?apptype=app")
    candidates.append(ORIGIN + safe_path + "?apptype=app")

    last_err = None
    for url in candidates:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "pc-thumbs"})
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            last_err = e
    raise last_err


def make_thumb(path, w, h):
    target = cache_file(path, w, h)
    if os.path.exists(target):
        return target
    with locks_guard:
        lock = locks.setdefault(target, threading.Lock())
    with lock:
        if os.path.exists(target):
            return target
        data = fetch_source(path)
        im = Image.open(io.BytesIO(data))
        tmp = target + ".tmp"
        if is_poster(path):
            im = im.convert("RGB")
            out = ImageOps.fit(im, (w, h), method=Image.LANCZOS)
            out.save(tmp, "JPEG", quality=82, optimize=True)
        else:
            im.draft("RGBA", (w * 4, h * 4))
            im = im.convert("RGBA")
            bbox = im.getbbox()
            if bbox:
                im = im.crop(bbox)
            im.thumbnail((w, h), Image.LANCZOS)
            canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
            canvas.paste(im, ((w - im.width) // 2, (h - im.height) // 2), im)
            out = canvas.quantize(colors=128, method=Image.Quantize.FASTOCTREE)
            out.save(tmp, "PNG", optimize=True)
        os.replace(tmp, target)
    with locks_guard:
        locks.pop(target, None)
    return target


def worker():
    while True:
        path, w, h = work.get()
        try:
            make_thumb(path, w, h)
        except Exception as e:  # noqa: BLE001 - registra e segue com os proximos
            print("prewarm falhou", path, e, flush=True)
        work.task_done()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def send(self, code, body=b"", ctype="text/plain", cache=False, extra_headers=None):
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Expose-Headers", "X-VodMux-Cache, X-VodMux-Ms")
            if cache:
                self.send_header("Cache-Control", "public, max-age=2592000, immutable")
            if extra_headers:
                for k, v in extra_headers.items():
                    self.send_header(k, str(v))
            self.end_headers()
            if body:
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Accept,Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path.startswith("/vod/"):
            parts = self.path.split("?", 1)
            return vodmux.handle_vod_request(self, parts[0], parts[1] if len(parts) > 1 else "")
        m = re.match(r"^/thumb/(\d+)x(\d+)(/[^?]+)", self.path)
        if not m:
            return self.send(404, b"not found")
        w, h, path = int(m.group(1)), int(m.group(2)), m.group(3)
        if (w, h) not in ALLOWED_SIZES or ".." in path or not PATH_RE.match(path):
            return self.send(400, b"bad request")
        try:
            ctype = "image/jpeg" if is_poster(path) else "image/png"
            with open(make_thumb(path, w, h), "rb") as f:
                self.send(200, f.read(), ctype, cache=True)
        except Exception as e:  # noqa: BLE001
            self.send(502, str(e).encode())

    def do_POST(self):
        if not self.path.startswith("/thumb/prewarm"):
            return self.send(404, b"not found")
        try:
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(min(n, 2_000_000)) or b"{}")
            sizes = [tuple(int(v) for v in s.split("x")) for s in body.get("sizes", [])]
            count = 0
            for path in body.get("paths", [])[:5000]:
                if ".." in path or not PATH_RE.match(path):
                    continue
                for w, h in sizes:
                    if (w, h) in ALLOWED_SIZES and not os.path.exists(cache_file(path, w, h)):
                        work.put((path, w, h))
                        count += 1
            self.send(200, json.dumps({"queued": count}).encode(), "application/json")
        except Exception as e:  # noqa: BLE001
            self.send(400, str(e).encode())


if __name__ == "__main__":
    for _ in range(3):
        threading.Thread(target=worker, daemon=True).start()
    print("pc-thumbs ouvindo na porta 8080 ->", ORIGIN, flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
