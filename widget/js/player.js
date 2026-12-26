/**
 * Play Channel - Player
 * TV Samsung Orsay: plugin SAMSUNG-INFOLINK-PLAYER (decodificador de hardware).
 *   - HLS precisa do sufixo "|COMPONENT=HLS" na URL.
 *   - SetDisplayArea usa coordenadas da base 960x540, mesmo com o app em 1280x720.
 *   - Os eventos do plugin sao registrados como string com o nome da funcao global.
 * PC: <video> HTML5 + hls.js (carregado sob demanda, nunca na TV).
 */
var VideoPlayer = {
    plugin: null,
    video: null,
    hls: null,
    useSamsung: false,
    currentUrl: "",
    state: "STOPPED",
    area: { x: 0, y: 0, w: 1280, h: 720 },
    retries: 0,
    retryTimer: null,
    RETRY_DELAYS: [2000, 5000, 10000],
    currentTimeMs: 0,
    durationMs: 0,
    pendingStartSec: 0,
    audioTrackIdx: 0,
    quality: "720p",
    QUALITY_LIST: ["720p", "1080p", "480p", "360p"],
    QUALITY_BITRATES: {
        "1080p": "3000000~5000000",
        "720p": "2000000~3000000",
        "480p": "1000000~1800000",
        "360p": "200000~700000"
    },

    init: function() {
        this.plugin = document.getElementById("pluginPlayer");
        this.video = document.getElementById("html5Video");

        if (RemoteKeys.isTV && this.plugin && typeof this.plugin.Play !== "undefined") {
            this.useSamsung = true;
            var p = this.plugin;
            p.OnConnectionFailed = "VideoPlayer.onConnectionFailed";
            p.OnNetworkDisconnected = "VideoPlayer.onNetworkDisconnected";
            p.OnStreamNotFound = "VideoPlayer.onStreamNotFound";
            p.OnRenderError = "VideoPlayer.onRenderError";
            p.OnAuthenticationFailed = "VideoPlayer.onAuthenticationFailed";
            p.OnBufferingStart = "VideoPlayer.onBufferingStart";
            p.OnBufferingComplete = "VideoPlayer.onBufferingComplete";
            p.OnRenderingComplete = "VideoPlayer.onRenderingComplete";
            p.OnStreamInfoReady = "VideoPlayer.onStreamInfoReady";
            p.OnCurrentPlayTime = "VideoPlayer.onCurrentPlayTime";
            log("[Player] Plugin SAMSUNG-INFOLINK-PLAYER ativo");
        } else {
            this.useSamsung = false;
            if (this.plugin && this.plugin.parentNode) this.plugin.style.display = "none";
            if (this.video) {
                this.video.style.display = "block";
                this.video.onplaying = function() {
                    VideoPlayer.onBuffering(false);
                    VideoPlayer.state = "PLAYING";
                    VideoPlayer.applyPendingStart();
                };
                this.video.onwaiting = function() { VideoPlayer.onBuffering(true); };
                this.video.ontimeupdate = function() {
                    if (VideoPlayer.video) {
                        VideoPlayer.currentTimeMs = Math.floor((VideoPlayer.video.currentTime || 0) * 1000);
                        if (VideoPlayer.video.duration && isFinite(VideoPlayer.video.duration)) {
                            VideoPlayer.durationMs = Math.floor(VideoPlayer.video.duration * 1000);
                        }
                        if (typeof App !== "undefined" && App.onVodTimeUpdate) App.onVodTimeUpdate();
                    }
                };
                this.video.onended = function() {
                    VideoPlayer.state = "STOPPED";
                    if (typeof App !== "undefined" && App.onPlaybackEnded) App.onPlaybackEnded();
                };
                this.video.onerror = function() { VideoPlayer.onError("Erro ao reproduzir o v\u00EDdeo."); };
            }
        }
    },

    isHls: function(url) {
        return url.indexOf(".m3u8") !== -1 || url.indexOf("/media/") !== -1;
    },

    // Reconecta sozinho quando o stream cai (queda de rede, servidor reiniciando...)
    scheduleRetry: function(msg) {
        if (this.retryTimer || !this.currentUrl) return;
        if (this.retries >= this.RETRY_DELAYS.length) {
            this.onError(msg);
            return;
        }
        var delay = this.RETRY_DELAYS[this.retries++];
        var n = this.retries;
        this.onBuffering(true);
        this.showNote("Reconectando (" + n + "/" + this.RETRY_DELAYS.length + ")...");
        this.retryTimer = setTimeout(function() {
            VideoPlayer.retryTimer = null;
            VideoPlayer.start(VideoPlayer.currentUrl);
        }, delay);
    },

    cancelRetry: function() {
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    },

    showNote: function(msg) {
        var el = document.getElementById("playerLoader");
        if (!el) return;
        el.innerHTML = "";
        el.appendChild(document.createTextNode(msg));
    },

    // Chamado pelo app ao escolher um canal ou filme: zera as tentativas
    play: function(url, startSec, quality) {
        if (!url) return;
        this.cancelRetry();
        this.retries = 0;
        this.currentTimeMs = startSec && startSec > 5 ? Math.floor(startSec) * 1000 : 0;
        this.durationMs = 0;
        this.audioTrackIdx = 0;
        this.quality = quality || "auto";
        this.pendingStartSec = startSec && startSec > 5 ? Math.floor(startSec) : 0;
        this.showNote("Carregando...");
        this.start(url);
    },

    buildSamsungUrl: function(url) {
        if (!this.isHls(url)) return url;
        var out = url + "|COMPONENT=HLS";
        // Se for playlist ja remuxada pelo servidor local (/vod/playlist.m3u8),
        // a qualidade ja foi escolhida no servidor (1 unica variante limpa)
        if (url.indexOf("/vod/playlist.m3u8") === -1 && this.quality && this.quality !== "auto" && this.QUALITY_BITRATES[this.quality]) {
            out += "|BITRATES=" + this.QUALITY_BITRATES[this.quality] + "|STARTBITRATE=HIGHEST";
        }
        return out;
    },

    start: function(url) {
        this.currentUrl = url;
        this.hideError();
        this.onBuffering(true);

        if (this.useSamsung) {
            try {
                this.plugin.Stop();
                this.applyArea();
                var playUrl = this.buildSamsungUrl(url);
                log("[Player] Play " + playUrl);
                this.plugin.Play(playUrl);
                this.state = "PLAYING";
            } catch (e) {
                this.onError("Falha no decodificador da TV: " + e);
            }
            return;
        }

        this.playHtml5(url);
    },

    safeVideoPlay: function(v) {
        try {
            var p = v.play();
            if (p && p["catch"]) p["catch"](function() {});
        } catch (e) {}
    },

    playHtml5: function(url) {
        var v = this.video;
        if (!v) return;
        if (this.hls) {
            try { this.hls.destroy(); } catch (e) {}
            this.hls = null;
        }
        if (this.isHls(url)) {
            var startPos = this.pendingStartSec || 0;
            this.loadHlsJs(function(ok) {
                if (ok && typeof Hls !== "undefined" && Hls.isSupported()) {
                    var cfg = {};
                    if (startPos > 0) {
                        cfg.startPosition = startPos;
                        VideoPlayer.pendingStartSec = 0;
                    }
                    var hls = new Hls(cfg);
                    VideoPlayer.hls = hls;
                    hls.loadSource(url);
                    hls.attachMedia(v);
                    hls.on(Hls.Events.MANIFEST_PARSED, function() {
                        VideoPlayer.applyHlsQuality(VideoPlayer.quality);
                        VideoPlayer.safeVideoPlay(v);
                    });
                    hls.on(Hls.Events.ERROR, function(ev, data) {
                        if (data && data.fatal) VideoPlayer.onError("Erro na transmiss\u00E3o HLS.");
                    });
                    return;
                }
                if (v.canPlayType("application/vnd.apple.mpegurl")) {
                    v.src = url;
                    try { v.load(); } catch (e2) {}
                    VideoPlayer.safeVideoPlay(v);
                    return;
                }
                VideoPlayer.onError("Este navegador n\u00E3o reproduz HLS (rode tools/get_hlsjs.py).");
            });
            return;
        }
        v.src = url;
        try { v.load(); } catch (e) {}
        this.safeVideoPlay(v);
    },

    qualityLabel: function(q) {
        return !q || q === "auto" ? "Auto" : String(q);
    },

    applyHlsQuality: function(q) {
        if (!this.hls || !this.hls.levels || !this.hls.levels.length) return;
        if (!q || q === "auto") {
            this.hls.currentLevel = -1;
            return;
        }
        var target = parseInt(q, 10);
        if (!target) { this.hls.currentLevel = -1; return; }
        var levels = this.hls.levels;
        var best = -1;
        var bestDiff = 999999;
        for (var i = 0; i < levels.length; i++) {
            var h = Number(levels[i].height || 0);
            if (!h) continue;
            var diff = Math.abs(h - target);
            if (diff < bestDiff) { bestDiff = diff; best = i; }
        }
        if (best >= 0) this.hls.currentLevel = best;
    },

    setQuality: function(q) {
        this.quality = q || "auto";
        if (this.hls) {
            this.applyHlsQuality(this.quality);
            return;
        }
        if (this.useSamsung && this.currentUrl && this.state !== "STOPPED") {
            var pos = this.getTimeSec();
            this.pendingStartSec = pos > 5 ? pos : 0;
            this.start(this.currentUrl);
        }
    },

    nextQuality: function() {
        var list = this.QUALITY_LIST;
        var idx = 0;
        for (var i = 0; i < list.length; i++) {
            if (list[i] === this.quality) { idx = i; break; }
        }
        var next = list[(idx + 1) % list.length];
        this.setQuality(next);
        return next;
    },

    loadHlsJs: function(cb) {
        if (typeof Hls !== "undefined") { cb(true); return; }
        var s = document.createElement("script");
        s.src = "js/hls.light.min.js";
        s.onload = function() { cb(true); };
        s.onerror = function() { cb(false); };
        document.getElementsByTagName("head")[0].appendChild(s);
    },

    stop: function() {
        this.cancelRetry();
        this.state = "STOPPED";
        this.pendingStartSec = 0;
        this.onBuffering(false);
        if (this.useSamsung) {
            try { this.plugin.Stop(); } catch (e) {}
            return;
        }
        if (this.hls) {
            try { this.hls.destroy(); } catch (e2) {}
            this.hls = null;
        }
        if (this.video) {
            try { this.video.pause(); } catch (e3) {}
            this.video.removeAttribute("src");
        }
    },

    togglePause: function() {
        if (this.state === "PLAYING") {
            this.state = "PAUSED";
            if (this.useSamsung) { try { this.plugin.Pause(); } catch (e) {} }
            else if (this.video) this.video.pause();
        } else if (this.state === "PAUSED") {
            this.state = "PLAYING";
            if (this.useSamsung) { try { this.plugin.Resume(); } catch (e2) {} }
            else if (this.video) this.safeVideoPlay(this.video);
        }
    },

    applyPendingStart: function() {
        if (!this.pendingStartSec) return;
        var sec = this.pendingStartSec;
        this.pendingStartSec = 0;
        if (this.useSamsung) {
            try { if (this.plugin.JumpForward) this.plugin.JumpForward(sec); } catch (e) {}
        } else if (this.video) {
            try { this.video.currentTime = sec; } catch (e2) {}
        }
    },

    seek: function(deltaSec) {
        if (!deltaSec || this.state === "STOPPED") return;
        if (this.useSamsung) {
            try {
                if (deltaSec > 0 && this.plugin.JumpForward) this.plugin.JumpForward(deltaSec);
                else if (deltaSec < 0 && this.plugin.JumpBackward) this.plugin.JumpBackward(-deltaSec);
                this.currentTimeMs = Math.max(0, this.currentTimeMs + deltaSec * 1000);
            } catch (e) {}
            return;
        }
        if (this.video) {
            try {
                var next = Math.max(0, (this.video.currentTime || 0) + deltaSec);
                if (this.video.duration && isFinite(this.video.duration)) next = Math.min(this.video.duration - 1, next);
                this.video.currentTime = next;
                this.currentTimeMs = Math.floor(next * 1000);
            } catch (e2) {}
        }
    },

    getTimeSec: function() {
        return Math.floor((this.currentTimeMs || 0) / 1000);
    },

    getDurationSec: function() {
        if (this.useSamsung && !this.durationMs && this.plugin && this.plugin.GetDuration) {
            try { this.durationMs = Number(this.plugin.GetDuration()) || 0; } catch (e) {}
        }
        return Math.floor((this.durationMs || 0) / 1000);
    },

    // Alterna faixa de audio (Dublado / Original) no player HTML5/hls.js
    // (na TV Samsung Orsay, metodos de selecao de stream sao bloqueados pelo instalador como UndocumentedAPI)
    nextAudioTrack: function() {
        if (this.hls && this.hls.audioTracks && this.hls.audioTracks.length > 1) {
            var tracks = this.hls.audioTracks;
            var next = ((this.hls.audioTrack || 0) + 1) % tracks.length;
            this.hls.audioTrack = next;
            this.audioTrackIdx = next;
            var label = tracks[next].name || tracks[next].lang || ("Faixa " + (next + 1));
            return { index: next, total: tracks.length, name: label };
        }
        return null;
    },

    // Coordenadas em pixels do app (1280x720)
    setWindow: function(x, y, w, h) {
        this.area = { x: x, y: y, w: w, h: h };
        if (this.useSamsung) {
            this.applyArea();
        } else if (this.video) {
            var frame = document.getElementById("videoFrame");
            if (w >= 1280) {
                this.video.style.position = "absolute";
                this.video.style.left = "0px";
                this.video.style.top = "0px";
                this.video.style.width = "1280px";
                this.video.style.height = "720px";
                this.video.style.zIndex = "20";
                document.body.appendChild(this.video);
            } else {
                this.video.style.position = "static";
                this.video.style.width = w + "px";
                this.video.style.height = h + "px";
                this.video.style.zIndex = "";
                if (frame && this.video.parentNode !== frame) frame.appendChild(this.video);
            }
        }
    },

    applyArea: function() {
        var a = this.area;
        var f = 960 / 1280;
        try {
            this.plugin.SetDisplayArea(Math.round(a.x * f), Math.round(a.y * f), Math.round(a.w * f), Math.round(a.h * f));
        } catch (e) {}
    },

    // ---- Eventos do plugin Samsung ----
    onBufferingStart: function() { VideoPlayer.onBuffering(true); },
    onBufferingComplete: function() {
        VideoPlayer.onBuffering(false);
        VideoPlayer.state = "PLAYING";
        VideoPlayer.retries = 0;
        VideoPlayer.showNote("Carregando...");
        VideoPlayer.applyPendingStart();
    },
    onRenderingComplete: function() {
        VideoPlayer.state = "STOPPED";
        if (typeof App !== "undefined" && App.onPlaybackEnded) App.onPlaybackEnded();
    },
    onStreamInfoReady: function() {
        VideoPlayer.applyArea();
        if (VideoPlayer.plugin && VideoPlayer.plugin.GetDuration) {
            try { VideoPlayer.durationMs = Number(VideoPlayer.plugin.GetDuration()) || 0; } catch (e) {}
        }
    },
    onCurrentPlayTime: function(ms) {
        VideoPlayer.currentTimeMs = Number(ms) || 0;
        if (typeof App !== "undefined" && App.onVodTimeUpdate) App.onVodTimeUpdate();
    },
    onConnectionFailed: function() { VideoPlayer.scheduleRetry("Falha de conex\u00E3o com o servidor de v\u00EDdeo."); },
    onNetworkDisconnected: function() { VideoPlayer.scheduleRetry("Rede desconectada."); },
    onStreamNotFound: function() { VideoPlayer.scheduleRetry("Conte\u00FAdo indispon\u00EDvel no momento."); },
    onRenderError: function(code) { VideoPlayer.scheduleRetry("Formato de v\u00EDdeo n\u00E3o suportado (" + code + ")."); },
    onAuthenticationFailed: function() {
        // Token vencido: o app renova o login e reabre o video
        VideoPlayer.onBuffering(true);
        if (typeof App !== "undefined" && App.onStreamAuthFailed) App.onStreamAuthFailed();
        else VideoPlayer.onError("Sess\u00E3o expirada.");
    },

    onBuffering: function(on) {
        var el = document.getElementById("playerLoader");
        if (el) el.style.display = on ? "block" : "none";
    },

    hideError: function() {
        var el = document.getElementById("playerError");
        if (el) el.style.display = "none";
    },

    onError: function(msg) {
        log("[Player] " + msg);
        this.onBuffering(false);
        var el = document.getElementById("playerError");
        if (!el) return;
        el.innerHTML = "";
        el.appendChild(document.createTextNode(msg));
        el.style.display = "block";
        setTimeout(function() { el.style.display = "none"; }, 6000);
    }
};
