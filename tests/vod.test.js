// Testa classificacao de canais (aonly/regionais) + catalogo VOD, detalhes, busca e reproducao.
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const APP = process.argv[2] || path.join(__dirname, "..", "widget");
const html = fs.readFileSync(path.join(APP, "index.html"), "utf8").replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, "");

const K = {
    KEY_0: 17, KEY_1: 101, KEY_2: 98, KEY_3: 6, KEY_4: 8, KEY_5: 9, KEY_6: 10, KEY_7: 12, KEY_8: 13, KEY_9: 14,
    KEY_UP: 29460, KEY_DOWN: 29461, KEY_LEFT: 4, KEY_RIGHT: 5, KEY_ENTER: 29443, KEY_RETURN: 88, KEY_EXIT: 45,
    KEY_RED: 108, KEY_GREEN: 20, KEY_YELLOW: 21, KEY_BLUE: 22, KEY_CH_UP: 68, KEY_CH_DOWN: 65, KEY_INFO: 31,
    KEY_PLAY: 71, KEY_PAUSE: 74, KEY_STOP: 70, KEY_FF: 72, KEY_RW: 69,
    KEY_VOL_UP: 7, KEY_VOL_DOWN: 11, KEY_MUTE: 27, KEY_PRECH: 259
};

let failures = 0;
function check(cond, msg) { console.log((cond ? "  OK   " : "  FAIL ") + msg); if (!cond) failures++; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SERVER_DATE = new Date(Date.UTC(2026, 11, 25, 23, 30, 0)).toUTCString();
const SRV = "http://192.168.0.10/px/tv.playchannel.com.br";

const wtChannels = [
    { id: 1, uid: "U1", name: "Record - MG", number: 4, logo: "/logo/1.png", hls: "/media/n/U1/a/playlist.m3u8?ch=U1", rating: 0, aonly: false },
    { id: 2, uid: "U2", name: "Globo Minas HD", number: 1286, logo: "/logo/2.png", hls: "/media/n/U2/a/playlist.m3u8?ch=U2", rating: 0, aonly: false },
    { id: 3, uid: "U3", name: "InterTV - MG", number: 1281, logo: "/logo/3.png", hls: "/media/n/U3/a/playlist.m3u8?ch=U3", rating: 0, aonly: false },
    { id: 4, uid: "U4", name: "Band - MG", number: 1283, logo: "/logo/4.png", hls: "/media/n/U4/a/playlist.m3u8?ch=U4", rating: 0, aonly: false },
    { id: 5, uid: "U5", name: "Rádio Evangelizar", number: 900, logo: "/logo/5.png", hls: "/media/n/U5/a/playlist.m3u8?ch=U5", rating: 0, aonly: true },
    { id: 6, uid: "U6", name: "Jazz", number: 1021, logo: "/logo/6.png", hls: "/media/n/U6/a/playlist.m3u8?ch=U6", rating: 0, aonly: true },
    { id: 7, uid: "U7", name: "Urban Movies", number: 305, logo: "/logo/7.png", hls: "/media/n/U7/a/playlist.m3u8?ch=U7", rating: 0, aonly: false },
    { id: 8, uid: "U8", name: "AlfaSex", number: 461, logo: "/logo/8.png", hls: "/media/n/U8/a/playlist.m3u8?ch=U8", rating: 18, aonly: false }
];

const vodCats = [
    { title: "", vods: [
        { name: "Jogando.Sujo.2020", portugueseTitle: "Jogando Sujo", selling: false },
        { name: "Grandes.esperanças.1998", portugueseTitle: "Grandes Esperanças", selling: false }
    ] },
    { title: "Animes", vods: [
        { name: "InuYasha.2001", portugueseTitle: "InuYasha - O Filme", selling: false }
    ] }
];

const movieMeta = {
    name: "Jogando.Sujo.2020",
    video_duration: "5130",
    watching_time: 0,
    playlist: "/media/v/Jogando.Sujo.2020/a/playlist.m3u8?vod=Jogando.Sujo.2020",
    metadata: {
        originalTitle: "Paydirt",
        portugueseTitle: "Jogando Sujo",
        year: "2020",
        ageRating: "16",
        audio: "ORIG-DUB",
        synopsisSummary: "Um ex-presidiario busca uma fortuna no deserto.",
        genres: [{ name: "Policial" }, { name: "Suspense" }]
    }
};

const seriesMeta = {
    portugueseTitle: "InuYasha - O Filme",
    year: "2001",
    ageRating: "10",
    audio: "ORIG-DUB",
    synopsisSummary: "Aventura de InuYasha.",
    genres: ["Animação"],
    seasons: {
        "0": {
            "1": { name: "InuYasha.Ep1", video_duration: "3000", playlist: "/media/v/InuYasha.Ep1/a/playlist.m3u8?vod=InuYasha.Ep1", metadata: { portugueseTitle: "Parte 1" } },
            "2": { name: "InuYasha.Ep2", video_duration: "3100", playlist: "/media/v/InuYasha.Ep2/a/playlist.m3u8?vod=InuYasha.Ep2", metadata: { portugueseTitle: "Parte 2" } }
        }
    }
};

(async () => {
    const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://localhost/" });
    const w = dom.window;
    const calls = { play: [], jumpFwd: [], jumpBack: [], paused: 0, resumed: 0, audioSet: [], xhr: [] };
    w.Common = { API: {
        TVKeyValue: function() { Object.assign(this, K); },
        Widget: function() { this.sendReadyEvent = () => {}; this.blockNavigation = () => {}; },
        Plugin: function() { this.unregistKey = () => {}; this.setOffScreenSaver = () => {}; }
    } };
    const p = w.document.getElementById("pluginPlayer");
    p.Play = (u) => { calls.play.push(u); return true; };
    p.Stop = () => {};
    p.Pause = () => { calls.paused++; };
    p.Resume = () => { calls.resumed++; };
    p.JumpForward = (s) => { calls.jumpFwd.push(s); };
    p.JumpBackward = (s) => { calls.jumpBack.push(s); };
    p.GetDuration = () => 5130000;
    p.SetDisplayArea = () => {};

    w.XMLHttpRequest = function() {
        const x = this;
        x.open = (m, u) => { x.m = m; x.u = u; };
        x.setRequestHeader = () => {};
        x.getResponseHeader = (h) => (h === "Date" ? SERVER_DATE : null);
        x.abort = () => {};
        x.send = () => {
            calls.xhr.push(x.u);
            let r = [404, ""];
            if (/\/categories\?t=TOK$/.test(x.u)) r = [200, JSON.stringify([{ id: 0, name: "Todos", rating: 0, channels: wtChannels }])];
            else if (/\/self\/accounts\?t=TOK$/.test(x.u)) r = [200, JSON.stringify({ email: "user@example.com" })];
            else if (/\/vod\/categories\/user%40example\.com\/1\?t=TOK$/.test(x.u)) r = [200, JSON.stringify(vodCats)];
            else if (/\/app\/metadata\/.*\/Jogando\.Sujo\.2020\?t=TOK$/.test(x.u)) r = [200, JSON.stringify(movieMeta)];
            else if (/\/app\/metadata\/.*\/InuYasha\.2001\?t=TOK$/.test(x.u)) r = [200, JSON.stringify(seriesMeta)];
            else if (/\/vod\/warm|guide|prewarm/.test(x.u)) r = [200, "{}"];
            setTimeout(() => { x.status = r[0]; x.responseText = r[1]; x.readyState = 4; x.onreadystatechange(); }, 5);
        };
    };

    const L = w.localStorage;
    L.setItem("PLAYCHANNEL_LOGGED_IN", "true");
    L.setItem("PLAYCHANNEL_JWT", "TOK");
    L.setItem("PLAYCHANNEL_SERVER", SRV);
    L.setItem("PLAYCHANNEL_USER", "demo");
    w.eval('var APP_CONFIG = {bridgeUrl:"http://192.168.0.10", providerHost:"tv.playchannel.com.br", defaultUser:""};');
    for (const f of ["js/remoteKeys.js", "js/player.js", "js/m3uParser.js", "js/app.js"]) {
        w.eval(fs.readFileSync(path.join(APP, f), "utf8"));
    }
    await sleep(40);
    if (!w.App.vkKeys.length) w.onload();
    await sleep(300);

    const press = (code, n) => {
        for (let i = 0; i < (n || 1); i++) {
            w.document.dispatchEvent(new w.KeyboardEvent("keydown", { keyCode: code, bubbles: true, cancelable: true }));
        }
    };
    const $ = (id) => w.document.getElementById(id);
    const q = (s) => w.document.querySelector(s);
    const visible = (id) => $(id).style.display !== "none";
    const App = w.App;

    console.log("== Classificacao de canais (regionais e somente audio) ==");
    check(App.normalizeServer("192.168.0.10") === SRV && App.normalizeServer("http://192.168.0.10/") === SRV, "normalizeServer completa IP local com /px/<providerHost>");
    const tvAberta = (App.categoriesMap["TV Aberta"] || []).map((c) => c.number).join(",");
    check(tvAberta === "4,1281,1283,1286", "TV Aberta inclui canais regionais 1281/1283/1286: " + tvAberta);
    const radios = (App.categoriesMap["Rádios"] || []).map((c) => c.number).join(",");
    check(radios === "900", "Radio Evangelizar (aonly) vai para Radios: " + radios);
    const musica = (App.categoriesMap["Música"] || []).map((c) => c.number).join(",");
    check(musica === "1021", "Jazz (aonly) vai para Musica: " + musica);
    const filmes = (App.categoriesMap["Filmes"] || []).map((c) => c.number).join(",");
    check(filmes === "305", "Urban Movies vai para Filmes: " + filmes);

    console.log("== Menu FILMES (VOD) e prateleiras ==");
    press(K.KEY_LEFT); // MENU (index 2)
    press(K.KEY_DOWN, 4); // index 6 = FILMES
    press(K.KEY_ENTER);
    await sleep(100);
    check(App.view === "vod" && visible("vodPanel"), "FILMES abre o painel VOD");
    check(App.vodCategories.length === 2 && App.vodCategories[0].title === "Destaques", "carrega categorias VOD (vazia -> Destaques)");
    check(q(".vtile.focused").textContent.indexOf("Jogando Sujo") !== -1, "primeiro filme focado: " + q(".vtile.focused").textContent);
    check(q(".vtile.focused img").getAttribute("src") === "http://192.168.0.10/thumb/120x170/images/Jogando.Sujo.2020_poster.jpg", "poster 120x170 vem de /thumb/");

    console.log("== Detalhes e reproducao VOD (remux, 4 cores, audio, qualidade, continuar) ==");
    press(K.KEY_RED); // A (vermelho) abre detalhes tambem
    await sleep(60);
    check(App.vodDetailOpen && visible("vodDetail"), "A (vermelho) abre detalhes do filme");
    check($("vodDetTitle").textContent === "Jogando Sujo" && /2020/.test($("vodDetMeta").textContent), "detalhes mostram titulo e metadados");
    check($("vodDetPoster").getAttribute("src") === "http://192.168.0.10/thumb/200x284/images/Jogando.Sujo.2020_poster.jpg", "poster 200x284 nos detalhes");
    check(App.vodDetailActions.some((a) => a.action === "quality" && /720p/.test(a.label)), "detalhes oferecem selecao de qualidade (padrao 720p)");
    check(App.vodDetailActions.some((a) => a.action === "audio" && /Dublado/.test(a.label)), "detalhes oferecem selecao de audio (padrao Dublado)");
    check(calls.xhr.some((u) => /\/vod\/warm\?vod=Jogando\.Sujo\.2020&q=720p&a=dub/.test(u)), "pre-aquece os 3 primeiros segmentos em RAM ao abrir detalhes");
    press(K.KEY_YELLOW); // C (amarelo): 720p -> 1080p
    check(App.vodQuality === "1080p", "C (amarelo) seleciona qualidade 1080p nos detalhes");
    press(K.KEY_BLUE); // D (azul): Dublado -> Original
    check(App.vodAudio === "orig", "D (azul) alterna audio para Original nos detalhes");
    press(K.KEY_RED); // A (vermelho) inicia o filme
    await sleep(50);
    const playUrl1 = calls.play[calls.play.length - 1];
    check(App.isFullscreen && App.playingVod && playUrl1 === "http://192.168.0.10/vod/playlist.m3u8?vod=Jogando.Sujo.2020&q=1080p&a=orig&t=TOK|COMPONENT=HLS", "toca filme VOD remuxado com audio na TV: " + playUrl1);
    check(visible("vodOsd") && $("vodOsdTitle").textContent === "Jogando Sujo" && /1080p/.test($("vodOsdState").textContent) && /Original/.test($("vodOsdState").textContent), "barra VOD exibe titulo, qualidade e audio");
    w.VideoPlayer.onCurrentPlayTime(125000);
    press(K.KEY_RIGHT); press(K.KEY_RIGHT); // +60s agrupado
    check(/PULANDO/.test($("vodOsdState").textContent) && $("vodOsdTime").textContent.indexOf("03:05") === 0, "DIREITA x2 move barra na hora (+60s -> 03:05)");
    await sleep(700);
    check(/q=1080p&a=orig&ss=185/.test(calls.play[calls.play.length - 1]) && App.vodBaseSec === 185, "apos 600ms pede fatia unica em ss=185");
    press(K.KEY_LEFT); // -30s -> 155
    await sleep(700);
    check(/q=1080p&a=orig&ss=155/.test(calls.play[calls.play.length - 1]) && App.vodBaseSec === 155, "ESQUERDA volta 30s via fatia ss=155");
    press(K.KEY_RED); // A (vermelho) pausa
    check(calls.paused === 1 && /PAUSADO/.test($("vodOsdState").textContent), "A (vermelho) pausa o filme");
    press(K.KEY_YELLOW); // C (amarelo): 1080p -> 480p
    check(App.vodQuality === "480p" && /q=480p&a=orig&ss=155/.test(calls.play[calls.play.length - 1]), "C (amarelo) troca qualidade em tela cheia mantendo posicao");
    press(K.KEY_BLUE); // D (azul): Original -> Dublado
    check(App.vodAudio === "dub" && /q=480p&a=dub&ss=155/.test(calls.play[calls.play.length - 1]), "D (azul) troca audio em tela cheia (Dublado) via remuxer");
    press(K.KEY_GREEN); // B (verde) volta aos detalhes
    await sleep(60);
    check(!App.isFullscreen && !App.playingVod && App.vodDetailOpen, "B (verde) sai do filme e volta aos detalhes");
    check(App.vodDetailActions[0].label === "CONTINUAR (02:35)", "salva progresso real (vodBaseSec + pos) e oferece CONTINUAR: " + App.vodDetailActions[0].label);

    console.log("== Multi-episodio (seasons) e busca VOD ==");
    press(K.KEY_GREEN); // B (verde) fecha detalhes
    press(K.KEY_DOWN); // categoria Animes
    press(K.KEY_ENTER); // InuYasha
    await sleep(60);
    check(App.vodDetailActions.length === 5 && /Parte 1/.test(App.vodDetailActions[0].label) && /Parte 2/.test(App.vodDetailActions[1].label), "seasons lista episodios clicaveis + qualidade + audio");
    press(K.KEY_RETURN);
    press(K.KEY_BLUE); // pesquisa VOD
    check(App.view === "search" && App.searchMode === "VOD", "D (azul) em FILMES abre busca de filmes");
    for (const c of "esperancas") {
        App.searchKey = App.searchKeys.findIndex((k) => k.value === c);
        press(K.KEY_ENTER);
    }
    check(App.searchResults.length === 1 && App.searchResults[0].name === "Grandes.esperanças.1998", "busca VOD ignora acentos (esperancas -> Grandes Esperanças)");
    press(K.KEY_YELLOW);
    check(App.searchQuery === "", "C (amarelo) limpa busca");

    console.log(failures ? "\n" + failures + " FALHA(S)" : "\nTODOS OS TESTES PASSARAM");
    process.exit(failures ? 1 : 0);
})();
