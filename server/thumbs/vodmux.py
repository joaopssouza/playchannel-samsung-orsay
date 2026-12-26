"""Remuxador HLS sob demanda para filmes VOD na TV Samsung Orsay (2012-2014).

Os filmes VOD do provedor CDNTV entregam video criptografado (AES-128) e audio em
faixas HLS separadas (#EXT-X-MEDIA:TYPE=AUDIO). O player de hardware das TVs Samsung
Orsay ignora faixas de audio separadas (reproduzindo sem som) e sofre com a
descriptografia AES-128 na CPU antiga.

Aqui o servidor local:
  1. Le a playlist master do filme usando o JWT do proprio usuario (/vod/info).
  2. Gera uma playlist HLS v3 simples, sem criptografia e com video+audio muxados
     na qualidade e faixa de audio escolhidas (/vod/playlist.m3u8).
  3. Remuxa cada segmento .ts sob demanda com ffmpeg (-c copy -copyts, sem recodificar
     video nem audio: < 2% CPU) e faz prefetch dos 2 proximos segmentos em RAM.
"""
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
import os
import re
import ssl
import subprocess
import tempfile
import threading
import time
import urllib.parse

ORIGIN = os.environ.get("PROVIDER_ORIGIN", "https://tv.playchannel.com.br").rstrip("/")
VOD_RE = re.compile(r"^[^/\\?#&\r\n]{1,200}$")
QUALITY_ORDER = ["360p", "480p", "720p", "1080p"]

# Caches limitados em RAM (LRU)
MASTER_CACHE = OrderedDict()   # (vod, tok_hash) -> (ts, info_dict)
TRACK_CACHE = OrderedDict()    # (vod, q, a_id, tok_hash) -> (ts, track_dict)
KEY_CACHE = OrderedDict()      # key_url -> (ts, hex_key)
SEG_CACHE = OrderedDict()      # (vod, q, a_id, idx) -> bytes
SEG_MAX_ITEMS = 32             # ~70 MB maximo em RAM (~3 min de buffer/historico)
PREFETCH_AHEAD = 6             # mantem os proximos 6 segmentos (~36s) prontos em RAM

CACHE_LOCK = threading.Lock()
SEG_LOCKS = {}
# Prefetch com 2 workers em ordem (o CDN limita banda por conexao, entao 2 sockets
# dobram o preenchimento do buffer de 36s em RAM sem disparar rate-limit excessivo).
PREFETCH_POOL = ThreadPoolExecutor(max_workers=2)
DL_POOL = ThreadPoolExecutor(max_workers=8)
PREFETCH_GEN = 0
_TLS_LOCAL = threading.local()
_SSL_CTX = ssl.create_default_context()


def _lru_get(cache, key, ttl=600):
    with CACHE_LOCK:
        item = cache.get(key)
        if not item:
            return None
        if ttl and time.time() - item[0] > ttl:
            cache.pop(key, None)
            return None
        cache.move_to_end(key)
        return item[1]


def _lru_put(cache, key, val, max_items, with_ts=True):
    with CACHE_LOCK:
        cache[key] = (time.time(), val) if with_ts else val
        cache.move_to_end(key)
        while len(cache) > max_items:
            cache.popitem(last=False)


def _fetch(url, timeout=20):
    """Baixa URL reusando conexao HTTP/1.1 Keep-Alive por thread (evita handshake TLS a cada segmento)."""
    parsed = urllib.parse.urlparse(url)
    host_key = (parsed.scheme, parsed.hostname, parsed.port)
    path_q = (parsed.path or "/") + (("?" + parsed.query) if parsed.query else "")
    hdrs = {
        "User-Agent": "pc-vodmux",
        "x-app-type": "app",
        "Origin": ORIGIN,
        "Referer": ORIGIN + "/",
        "Connection": "keep-alive",
    }
    conns = getattr(_TLS_LOCAL, "conns", None)
    if conns is None:
        conns = {}
        _TLS_LOCAL.conns = conns

    for attempt in range(2):
        conn = conns.get(host_key)
        if conn is None:
            if parsed.scheme == "https":
                conn = http.client.HTTPSConnection(parsed.hostname, parsed.port or 443, timeout=timeout, context=_SSL_CTX)
            else:
                conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=timeout)
            conns[host_key] = conn
        try:
            conn.request("GET", path_q, headers=hdrs)
            resp = conn.getresponse()
            data = resp.read()
            if resp.will_close:
                try:
                    conn.close()
                except Exception:
                    pass
                conns.pop(host_key, None)
            if resp.status in (301, 302, 303, 307, 308) and resp.getheader("Location"):
                loc = urllib.parse.urljoin(url, resp.getheader("Location"))
                return _fetch(loc, timeout=timeout)
            if resp.status >= 400:
                raise RuntimeError("HTTP %d ao buscar %s" % (resp.status, parsed.path))
            return data
        except (http.client.HTTPException, OSError):
            try:
                conn.close()
            except Exception:
                pass
            conns.pop(host_key, None)
            if attempt == 1:
                raise
    raise RuntimeError("Falha ao buscar " + url)


def _tok_hash(tok):
    return hashlib.sha1(tok.encode("utf-8")).hexdigest()[:12]


def _resolve_url(base_url, rel):
    return urllib.parse.urljoin(base_url, rel)


def _parse_attrs(attr_str):
    out = {}
    for m in re.finditer(r'([A-Z0-9-]+)=("([^"]*)"|([^,]*))', attr_str):
        out[m.group(1)] = m.group(3) if m.group(3) is not None else m.group(4)
    return out


def get_master_info(vod, token):
    th = _tok_hash(token)
    cached = _lru_get(MASTER_CACHE, (vod, th), ttl=600)
    if cached:
        return cached

    enc_vod = urllib.parse.quote(vod, safe="._-")
    master_url = "%s/media/v/%s/a/playlist.m3u8?vod=%s&t=%s" % (
        ORIGIN, enc_vod, enc_vod, urllib.parse.quote(token, safe="")
    )
    text = _fetch(master_url).decode("utf-8", errors="replace")
    lines = [l.strip() for l in text.splitlines() if l.strip()]

    audios = []
    variants = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith("#EXT-X-MEDIA:"):
            attrs = _parse_attrs(line[len("#EXT-X-MEDIA:"):])
            if attrs.get("TYPE") == "AUDIO" and attrs.get("URI"):
                raw_name = attrs.get("NAME", "Audio %d" % (len(audios) + 1))
                # Corrige eventual mojibake UTF-8/Latin-1 do provedor
                try:
                    raw_name = raw_name.encode("latin-1").decode("utf-8")
                except Exception:
                    pass
                audios.append({
                    "id": str(len(audios)),
                    "lang": attrs.get("LANGUAGE", ""),
                    "name": raw_name,
                    "default": attrs.get("DEFAULT", "").upper() == "YES",
                    "uri": _resolve_url(master_url, attrs["URI"]),
                })
        elif line.startswith("#EXT-X-STREAM-INF:") and i + 1 < len(lines):
            attrs = _parse_attrs(line[len("#EXT-X-STREAM-INF:"):])
            uri = _resolve_url(master_url, lines[i + 1])
            res = attrs.get("RESOLUTION", "")
            height = 0
            if "x" in res:
                try:
                    height = int(res.split("x")[1])
                except ValueError:
                    height = 0
            bw = int(attrs.get("BANDWIDTH", "0") or "0")
            label = ("%dp" % height) if height else ("bw%d" % bw)
            variants.append({
                "label": label,
                "height": height,
                "bandwidth": bw,
                "uri": uri,
            })
            i += 1
        i += 1

    variants.sort(key=lambda v: v["height"] or v["bandwidth"])
    info = {"vod": vod, "variants": variants, "audios": audios}
    _lru_put(MASTER_CACHE, (vod, th), info, max_items=30)
    return info


def _pick_variant(variants, q):
    if not variants:
        return None
    q = (q or "720p").lower()
    if q == "auto":
        q = "720p"
    for v in variants:
        if v["label"].lower() == q:
            return v
    # Fallback: mais proximo da altura pedida
    m = re.match(r"^(\d+)p$", q)
    if m:
        target = int(m.group(1))
        return min(variants, key=lambda v: abs((v["height"] or 720) - target))
    return variants[-1]


def _pick_audio(audios, pref):
    if not audios:
        return None
    pref = (pref or "dub").lower()
    if pref.isdigit():
        idx = int(pref)
        if 0 <= idx < len(audios):
            return audios[idx]
    if pref in ("dub", "pt", "dublado"):
        for a in audios:
            if a["lang"].lower().startswith("pt") or "dubl" in a["name"].lower():
                return a
        for a in audios:
            if a["default"]:
                return a
        return audios[0]
    if pref in ("orig", "original", "en"):
        for a in audios:
            if "orig" in a["name"].lower() or (a["lang"] and not a["lang"].lower().startswith("pt")):
                return a
        return audios[-1]
    return audios[0]


def _parse_media_playlist(url):
    text = _fetch(url).decode("utf-8", errors="replace")
    segs = []
    key_uri = None
    key_iv = None
    target_dur = 7
    media_seq = 0
    cur_dur = 6.0
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-TARGETDURATION:"):
            try:
                target_dur = int(float(line.split(":", 1)[1]))
            except ValueError:
                pass
        elif line.startswith("#EXT-X-MEDIA-SEQUENCE:"):
            try:
                media_seq = int(line.split(":", 1)[1])
            except ValueError:
                pass
        elif line.startswith("#EXT-X-KEY:"):
            attrs = _parse_attrs(line[len("#EXT-X-KEY:"):])
            if attrs.get("METHOD") == "AES-128" and attrs.get("URI"):
                key_uri = _resolve_url(url, attrs["URI"])
                iv = attrs.get("IV", "")
                if iv.lower().startswith("0x"):
                    key_iv = iv[2:].zfill(32)
                else:
                    key_iv = None
            elif attrs.get("METHOD") == "NONE":
                key_uri = None
                key_iv = None
        elif line.startswith("#EXTINF:"):
            try:
                cur_dur = float(line.split(":", 1)[1].split(",")[0])
            except ValueError:
                cur_dur = 6.0
        elif not line.startswith("#"):
            segs.append({
                "uri": _resolve_url(url, line),
                "dur": cur_dur,
                "key_uri": key_uri,
                "key_iv": key_iv,
            })
    return {"target_dur": target_dur, "media_seq": media_seq, "segs": segs}


def get_track(vod, q, a_pref, token):
    info = get_master_info(vod, token)
    var = _pick_variant(info["variants"], q)
    if not var:
        raise ValueError("Nenhuma variante HLS encontrada")
    aud = _pick_audio(info["audios"], a_pref)
    a_id = aud["id"] if aud else "none"
    th = _tok_hash(token)
    cache_key = (vod, var["label"], a_id, th)
    cached = _lru_get(TRACK_CACHE, cache_key, ttl=600)
    if cached:
        return cached

    fv = DL_POOL.submit(_parse_media_playlist, var["uri"])
    fa = DL_POOL.submit(_parse_media_playlist, aud["uri"]) if aud else None
    v_pl = fv.result()
    a_pl = fa.result() if fa else None

    track = {
        "vod": vod,
        "quality": var["label"],
        "audio_id": a_id,
        "audio_name": aud["name"] if aud else "",
        "target_dur": v_pl["target_dur"],
        "media_seq": v_pl["media_seq"],
        "v_segs": v_pl["segs"],
        "a_segs": a_pl["segs"] if a_pl else [],
    }
    _lru_put(TRACK_CACHE, cache_key, track, max_items=20)
    return track


def _get_key_hex(key_uri):
    cached = _lru_get(KEY_CACHE, key_uri, ttl=1800)
    if cached:
        return cached
    raw = _fetch(key_uri)
    hx = raw.hex()
    _lru_put(KEY_CACHE, key_uri, hx, max_items=40)
    return hx


def _decrypt_aes128(data, key_uri, key_iv, seq):
    key_hex = _get_key_hex(key_uri)
    iv_hex = key_iv if key_iv else ("%032x" % seq)
    p = subprocess.run(
        ["openssl", "enc", "-d", "-aes-128-cbc", "-K", key_hex, "-iv", iv_hex],
        input=data,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    return p.stdout


def _fetch_segment(seg, seq):
    raw = _fetch(seg["uri"], timeout=25)
    if seg.get("key_uri"):
        return _decrypt_aes128(raw, seg["key_uri"], seg.get("key_iv"), seq)
    return raw


def _remux_ts(v_bytes, a_bytes):
    with tempfile.NamedTemporaryFile(suffix=".ts") as vf, tempfile.NamedTemporaryFile(suffix=".ts") as af:
        vf.write(v_bytes)
        vf.flush()
        af.write(a_bytes)
        af.flush()
        p = subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-i", vf.name, "-i", af.name,
                "-map", "0:v:0", "-map", "1:a:0",
                "-c", "copy", "-copyts", "-muxdelay", "0", "-muxpreload", "0",
                "-f", "mpegts", "pipe:1",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        )
        return p.stdout


def _bump_prefetch_gen():
    global PREFETCH_GEN
    with CACHE_LOCK:
        PREFETCH_GEN += 1
        return PREFETCH_GEN


def _schedule_prefetch(vod, q_label, a_id, start_idx, count, total_len, token, gen):
    for off in range(count):
        idx = start_idx + off
        if idx >= total_len:
            break
        seg_key = (vod, q_label, a_id, idx)
        with CACHE_LOCK:
            already = seg_key in SEG_CACHE or seg_key in SEG_LOCKS
        if not already:
            PREFETCH_POOL.submit(_prefetch_safe, vod, q_label, a_id, idx, token, gen)


def build_segment(vod, q, a_pref, idx, token, prefetch=True):
    track = get_track(vod, q, a_pref, token)
    v_segs = track["v_segs"]
    if idx < 0 or idx >= len(v_segs):
        raise IndexError("segmento fora do intervalo")

    seg_key = (vod, track["quality"], track["audio_id"], idx)
    cache_hit = False
    with CACHE_LOCK:
        hit = SEG_CACHE.get(seg_key)
        if hit is not None:
            SEG_CACHE.move_to_end(seg_key)
            cache_hit = True
        else:
            lock = SEG_LOCKS.setdefault(seg_key, threading.Lock())
        gen = PREFETCH_GEN

    if hit is None:
        with lock:
            with CACHE_LOCK:
                hit = SEG_CACHE.get(seg_key)
                if hit is not None:
                    cache_hit = True
            if hit is None:
                seq = track["media_seq"] + idx
                a_segs = track["a_segs"]
                fv = DL_POOL.submit(_fetch_segment, v_segs[idx], seq)
                fa = DL_POOL.submit(_fetch_segment, a_segs[idx], seq) if idx < len(a_segs) else None
                v_data = fv.result()
                a_data = fa.result() if fa else None
                out = _remux_ts(v_data, a_data) if a_data else v_data
                _lru_put(SEG_CACHE, seg_key, out, max_items=SEG_MAX_ITEMS, with_ts=False)
                hit = out
        with CACHE_LOCK:
            SEG_LOCKS.pop(seg_key, None)

    if prefetch:
        _schedule_prefetch(vod, track["quality"], track["audio_id"], idx + 1, PREFETCH_AHEAD, len(v_segs), token, gen)
    return hit, cache_hit


def _prefetch_safe(vod, q, a_id, idx, token, gen):
    with CACHE_LOCK:
        if gen != PREFETCH_GEN:
            return
    try:
        build_segment(vod, q, a_id, idx, token, prefetch=False)
    except Exception:  # noqa: BLE001
        pass


def _find_start_idx(v_segs, ss):
    if not ss or ss <= 0 or not v_segs:
        return 0, 0.0
    acc = 0.0
    for i, seg in enumerate(v_segs):
        if acc + seg["dur"] > ss:
            return i, acc
        acc += seg["dur"]
    return max(0, len(v_segs) - 1), max(0.0, acc - v_segs[-1]["dur"])


def warm_vod(vod, q, a_pref, token, ss=0.0):
    """Pre-carrega sequencialmente em RAM os proximos segmentos do ponto desejado."""
    track = get_track(vod, q, a_pref, token)
    v_segs = track["v_segs"]
    start_idx, actual_sec = _find_start_idx(v_segs, ss)
    gen = _bump_prefetch_gen()
    queued = 0
    for off in range(PREFETCH_AHEAD):
        idx = start_idx + off
        if idx < len(v_segs):
            seg_key = (vod, track["quality"], track["audio_id"], idx)
            with CACHE_LOCK:
                already = seg_key in SEG_CACHE or seg_key in SEG_LOCKS
            if not already:
                PREFETCH_POOL.submit(_prefetch_safe, vod, track["quality"], track["audio_id"], idx, token, gen)
                queued += 1
    return {
        "vod": vod,
        "quality": track["quality"],
        "audio": track["audio_id"],
        "start_idx": start_idx,
        "start_sec": round(actual_sec, 1),
        "queued": queued,
    }


def build_playlist(vod, q, a_pref, token, ss=0.0):
    """Gera playlist HLS v3 ja fatiada a partir de `ss` segundos (seek/continuar instantaneo)."""
    track = get_track(vod, q, a_pref, token)
    enc_vod = urllib.parse.quote(vod, safe="._-")
    enc_tok = urllib.parse.quote(token, safe="")
    q_label = track["quality"]
    a_id = track["audio_id"]
    v_segs = track["v_segs"]
    start_idx, actual_sec = _find_start_idx(v_segs, ss)

    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        "#EXT-X-TARGETDURATION:%d" % max(1, track["target_dur"]),
        "#EXT-X-MEDIA-SEQUENCE:%d" % (track["media_seq"] + start_idx),
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ]
    for i in range(start_idx, len(v_segs)):
        seg = v_segs[i]
        lines.append("#EXTINF:%.3f," % seg["dur"])
        lines.append("/vod/seg/%d.ts?vod=%s&q=%s&a=%s&t=%s" % (i, enc_vod, q_label, a_id, enc_tok))
    lines.append("#EXT-X-ENDLIST")

    # Cancela prefetches antigos e aquece sequencialmente a partir do ponto fatiado
    gen = _bump_prefetch_gen()
    _schedule_prefetch(vod, q_label, a_id, start_idx, PREFETCH_AHEAD, len(v_segs), token, gen)
    return "\n".join(lines) + "\n", actual_sec


def handle_vod_request(handler, path_only, query_str):
    qs = urllib.parse.parse_qs(query_str)
    vod = (qs.get("vod") or [""])[0]
    token = (qs.get("t") or [""])[0]
    if not vod or not token or ".." in vod or not VOD_RE.match(vod):
        return handler.send(400, b"bad vod request")

    try:
        if path_only == "/vod/info":
            info = get_master_info(vod, token)
            payload = {
                "vod": info["vod"],
                "qualities": [v["label"] for v in info["variants"]],
                "audios": [{"id": a["id"], "lang": a["lang"], "name": a["name"], "default": a["default"]} for a in info["audios"]],
            }
            return handler.send(200, json.dumps(payload).encode("utf-8"), "application/json")

        if path_only == "/vod/warm":
            q = (qs.get("q") or ["720p"])[0]
            a = (qs.get("a") or ["dub"])[0]
            try:
                ss = float((qs.get("ss") or ["0"])[0])
            except ValueError:
                ss = 0.0
            res = warm_vod(vod, q, a, token, ss=ss)
            return handler.send(200, json.dumps(res).encode("utf-8"), "application/json")

        if path_only == "/vod/playlist.m3u8":
            q = (qs.get("q") or ["720p"])[0]
            a = (qs.get("a") or ["dub"])[0]
            try:
                ss = float((qs.get("ss") or qs.get("pre") or ["0"])[0])
            except ValueError:
                ss = 0.0
            m3u, _actual_sec = build_playlist(vod, q, a, token, ss=ss)
            return handler.send(200, m3u.encode("utf-8"), "application/vnd.apple.mpegurl")

        m = re.match(r"^/vod/seg/(\d+)\.ts$", path_only)
        if m:
            idx = int(m.group(1))
            q = (qs.get("q") or ["720p"])[0]
            a = (qs.get("a") or ["dub"])[0]
            t0 = time.time()
            ts_bytes, hit = build_segment(vod, q, a, idx, token, prefetch=True)
            ms = int((time.time() - t0) * 1000)
            return handler.send(
                200,
                ts_bytes,
                "video/mp2t",
                cache=False,
                extra_headers={"X-VodMux-Cache": "HIT" if hit else "MISS", "X-VodMux-Ms": str(ms)},
            )

        return handler.send(404, b"not found")
    except (BrokenPipeError, ConnectionResetError):
        return None
    except Exception as e:  # noqa: BLE001
        print("[vodmux] erro", path_only, vod, e, flush=True)
        return handler.send(502, str(e).encode("utf-8"))
