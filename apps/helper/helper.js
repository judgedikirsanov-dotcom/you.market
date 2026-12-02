#!/usr/bin/env node
// ============================================================================
// helper.js — приложение you.market (локальный помощник, этап 4 дорожной карты).
//
// При запуске помощник сам раздаёт страницу приложения — тот же интерфейс, что
// на сайте (apps/web), — с 127.0.0.1, и открывает её окном приложения в браузере
// по умолчанию (--app, без вкладок и адресной строки; в консоли — не открывает
// с --no-window). Пользователь сразу ищет и работает с карточками внутри
// приложения; сайт you.market остаётся запасным путём (там — релей, «Шаттл»,
// расширение). Пока окно открыто, страница «дышит» в /ping?ui=1 — закрыл окно,
// остановился и помощник; кнопка «закрыть» в приложении делает то же.
//
// Обход источников (по запросу страницы) идёт по одному, с паузами, в браузере
// пользователя (по умолчанию — браузер системы, если он на Chromium; иначе
// Chrome / Edge / Brave / Chromium) с ОТДЕЛЬНЫМ профилем. На каждой странице
// выполняется та же функция сбора, что и в закладке (FSBridge.collect +
// buildPayload из apps/web/bridge-lib.js), и отчёт возвращается странице.
//
// Как это устроено:
//   • браузер запускается с --remote-debugging-port=<фиксированный порт> и
//     --user-data-dir=<свой профиль>. Не --remote-debugging-pipe и не порт 0:
//     замерено на Chrome 143, что pipe и нулевой порт выставляют
//     navigator.webdriver = true, а фиксированный порт — нет. Никаких флагов
//     автоматизации и никакой подмены отпечатка браузера;
//   • по CDP (встроенный WebSocket в Node.js) помощник открывает одну вкладку
//     на поиск, внедряет в неё библиотеки страницы (filter-core.js, core.js,
//     bridge-lib.js — те же файлы, что подключает сайт) и ходит по адресам
//     из плана; после каждого адреса опрашивает FSBridge.collect() и забирает
//     лучший отчёт; между источниками — пауза; после поиска браузер закрывается;
//   • HTTP API на 127.0.0.1 (см. README): GET / (страница приложения),
//     GET /status, GET /ping, POST /search, GET /job/<sid>?after=N,
//     POST /cancel, POST /shutdown. Страница сайта зовёт его со своего origin
//     (иначе 403), страница приложения — с того же; заголовок Host — только
//     127.0.0.1 или localhost;
//   • в один исполняемый файл собирает apps/helper/build.js (Node SEA): туда
//     вшиваются страница приложения, библиотеки и номер версии;
//   • окружение встроенного браузера (Chrome for Testing): помощник сам
//     скачивает закреплённую версию с официальных эндпоинтов Google, сам
//     распаковывает (zip без зависимостей, на zlib) и сам решает, какую
//     версию считать основной; версия назначается только после приёмочного
//     запуска, дважды не запустившаяся — откат на предыдущую;
//   • установленный встроенный Chrome — основной браузер: один экземпляр
//     живёт всю сессию (окно --app при старте), обход источников идёт
//     фоновыми вкладками того же браузера, между поисками ничего не
//     перезапускается; смерть окна в середине поиска доходит источники
//     перезапуском без окна. Системные браузеры — фолбэк и ручной выбор
//     (--browser, FS_BROWSER, выбор в приложении)
//
//   node apps/helper/helper.js                          — слушать 127.0.0.1:8765, открыть окно
//   node apps/helper/helper.js --port 8766 --origin http://127.0.0.1:8000
//   node apps/helper/helper.js --no-window              — без окна (сервер и API)
//   node apps/helper/helper.js --version
//
// Аргументы — в --help; протокол — в README.md.
// ============================================================================
"use strict";

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const vm = require("vm");
const zlib = require("zlib");
const { Readable } = require("stream");
const { spawn, spawnSync } = require("child_process");

// СБОРКА: apps/helper/build.js заменяет маркер между комментариями
// /*__FS_BUILD__*/ и /*__FS_END__*/ на объект
//   { version, site, embedded: { "index.html": "…", "app.js": "…", … } }
// — так в одном исполняемом файле оказываются и номер версии, и библиотеки
// страницы (внедряются во вкладки обхода), и сама страница приложения (index.html,
// app.js и остальные файлы сайта): помощник раздаёт её с 127.0.0.1, и приложение
// работает целиком на устройстве. При запуске из репозитория маркер остаётся
// пустым — всё читается с диска (version.json и apps/web).
const BUILD = /*__FS_BUILD__*/null/*__FS_END__*/;

const HERE = __dirname;
const WEB_DIR = path.join(HERE, "..", "web");
// внедряются в каждую вкладку обхода (в том же порядке, что подключает сайт)
const LIB_FILES = ["filter-core.js", "core.js", "bridge-lib.js"];
// раздаются как страница приложения (по адресам с теми же именами)
const UI_FILES = ["index.html", "app.js", "bridge-lib.js", "filter-core.js", "core.js",
                  "planner.js", "shuttle.js", "channels.js", "version.json"];

// сайт-агрегатор: только его origin (плюс --origin) может обращаться к помощнику
const SITE_ORIGIN = "https://judgedikirsanov-dotcom.github.io";
const LATEST_URL = "https://github.com/judgedikirsanov-dotcom/you.market/releases/latest/download/latest.json";
const RELEASES_URL = "https://github.com/judgedikirsanov-dotcom/you.market/releases/latest";

// источники, которые помощнику разрешено обходить (id — как на странице)
const SOURCE_IDS = ["google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia", "ozon", "avito", "ali"];
const SOURCE_NAMES = { google: "Google", yandex: "Яндекс", bing: "Bing", ddg: "DuckDuckGo", brave: "Brave",
                       mojeek: "Mojeek", marginalia: "Marginalia", ozon: "Ozon", avito: "Avito", ali: "AliExpress" };

const DEFAULT_PORT = 8765;
const SID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BODY = 64 * 1024;
const MAX_SOURCES = 12;
const JOBS_KEEP = 4;                 // сколько последних поисков помнит помощник
const JOB_TTL_MS = 10 * 60 * 1000;   // и как долго страницу ещё ждут отчёты
const START_MS = 20000;              // браузер должен открыть порт отладки
const NAV_MS = 15000;                // предельное время на один источник
const AFTER_LOAD_MS = 5000;          // после загрузки ждём появления результатов
const STILL_MS = 1200;               // …но не дольше, чем страница стоит на месте без результатов
const SETTLE_MS = 600;               // результатов достаточно — даём договориться странице
const POLL_MS = 350;
const GOOD_ITEMS = 3;                // «достаточно» результатов у источника
const CLOSE_MS = 5000;
const UPDATE_MS = 4000;
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const UI_LOST_MS = 15000;             // столько молчит сердце закрытого окна приложения
const BROWSER_CHECK_MS = 7 * 24 * 60 * 60 * 1000;   // манифест стабильного канала — раз в неделю
const BROWSER_KEEP_MS = 28 * 24 * 60 * 60 * 1000;   // и не чаще, чем установленной версии исполнится 28 дней

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const time = () => new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// ---- версия и библиотеки страницы: из сборки или с диска -------------------------
function readBuild(){
  if (BUILD) return BUILD;
  let version = "";
  try { version = String(JSON.parse(fs.readFileSync(path.join(HERE, "..", "..", "version.json"), "utf8")).version || ""); }
  catch (e){}
  return { version: version, site: SITE_ORIGIN, embedded: null };
}
const BUILD_INFO = readBuild();

function libSource(name){
  if (BUILD_INFO.embedded && BUILD_INFO.embedded[name]) return BUILD_INFO.embedded[name];
  // version.json лежит в корне репозитория, остальные файлы страницы — в apps/web
  const file = name === "version.json" ? path.join(HERE, "..", "..", "version.json") : path.join(WEB_DIR, name);
  return fs.readFileSync(file, "utf8");
}
// есть ли страница приложения (в сборке — вшита, в репозитории — файлы apps/web):
// если есть, «/» отдаёт её, а страницу человека со статусом — «/status»
function uiAvailable(){
  if (BUILD_INFO.embedded && BUILD_INFO.embedded["index.html"]) return true;
  try { return fs.statSync(path.join(WEB_DIR, "index.html")).isFile(); } catch (e){ return false; }
}
function uiFile(name){
  if (!UI_FILES.includes(name)) return null;   // отдаём только известные файлы
  try { return libSource(name); } catch (e){ return null; }
}
// скрипт, который внедряется в каждую вкладку до/loading страницы источника:
// библиотеки сайта в том же порядке, что и в <script> страницы, — в своей
// области видимости, чтобы не мешать скриптам самого источника
function injectSource(){
  return "(function(){" + LIB_FILES.map(libSource).join("\n;\n") + "\n;})();";
}
// FSBridge на стороне Node (узнать источник по хосту адреса): библиотека
// выполняется в пустом контексте без window и module и попадает в контекст
// как FSBridge — тот же файл, что работает в закладке и в расширении
let FB = null;
function bridge(){
  if (!FB){
    const ctx = vm.createContext({});
    vm.runInContext(libSource("bridge-lib.js"), ctx, { filename: "bridge-lib.js" });
    FB = ctx.FSBridge;
    if (!FB || typeof FB.detectSrcFromHost !== "function") throw new Error("bridge-lib.js не собрался в FSBridge");
  }
  return FB;
}

function cmpVersion(a, b){
  const pa = String(a || "").split(".").map(Number), pb = String(b || "").split(".").map(Number);
  for (let i = 0; i < 3; i++){
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

// ---- аргументы командной строки ------------------------------------------------
function parseOrigin(s){
  let u;
  try { u = new URL(String(s)); } catch (e){ return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if ((u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
  return u.origin;
}

function parseArgs(argv){
  const o = { port: DEFAULT_PORT, host: "127.0.0.1", origins: [], browser: null, browserArgs: [],
              headless: null, dataDir: null, pause: 1500, quiet: false, noBrowser: false,
              noUpdate: false, noBrowserUpdate: false, noWindow: false, version: false, help: false };
  for (let i = 0; i < argv.length; i++){
    const a = argv[i];
    const val = function(what){
      if (i + 1 >= argv.length) throw new Error(a + " — не хватает значения (" + what + ")");
      return argv[++i];
    };
    switch (a){
      case "--port": {
        const p = parseInt(val("число"), 10);
        if (!(p >= 1 && p <= 65535)) throw new Error("--port — число от 1 до 65535");
        o.port = p; break;
      }
      case "--host": o.host = val("адрес"); break;
      case "--origin": {
        const u = parseOrigin(val("адрес"));
        if (!u) throw new Error("--origin — адрес вида https://site.example[:порт], без пути");
        o.origins.push(u); break;
      }
      case "--browser": o.browser = val("путь к браузеру"); break;
      case "--browser-arg": o.browserArgs.push(val("флаг браузера")); break;
      case "--data-dir": o.dataDir = val("папка"); break;
      case "--pause": {
        const p = parseInt(val("число"), 10);
        if (!(p >= 0 && p <= 60000)) throw new Error("--pause — число миллисекунд от 0 до 60000");
        o.pause = p; break;
      }
      case "--headless": o.headless = true; break;
      case "--headed": o.headless = false; break;
      case "--no-browser": o.noBrowser = true; break;
      case "--no-update": o.noUpdate = true; break;
      case "--no-browser-update": o.noBrowserUpdate = true; break;
      case "--no-window": o.noWindow = true; break;
      case "--quiet": o.quiet = true; break;
      case "--version": o.version = true; break;
      case "--help": case "-h": o.help = true; break;
      default: throw new Error("неизвестный аргумент «" + a + "» — помощник --help");
    }
  }
  // FS_BROWSER и FS_BROWSER_ARGS — то же, что --browser и --browser-arg
  // (аргументы через «|»); для тестов и диагностики
  if (!o.browser && process.env.FS_BROWSER) o.browser = process.env.FS_BROWSER;
  if (process.env.FS_BROWSER_ARGS)
    String(process.env.FS_BROWSER_ARGS).split("|").map((s) => s.trim()).filter(Boolean).forEach((s) => o.browserArgs.push(s));
  if (!["127.0.0.1", "localhost", "::1"].includes(o.host))
    throw new Error("помощник слушает только локальный адрес (127.0.0.1, localhost, ::1), получено «" + o.host + "»");
  return o;
}

const HELP = [
  "локальный помощник you.market — приложение: страница поиска работает от него, обход источников — в браузере с отдельным профилем",
  "  node helper.js                        слушать http://127.0.0.1:" + DEFAULT_PORT + " и открыть окно приложения",
  "  --port N                              другой порт (по умолчанию " + DEFAULT_PORT + ")",
  "  --origin АДРЕС                        дополнительный origin страницы, которому разрешён доступ",
  "                                        (например http://127.0.0.1:8000 — для локальной страницы)",
  "  --browser ПУТЬ                        браузер на Chromium (иначе встроенный Chrome, затем браузер по умолчанию, Chrome, Edge, Brave, Chromium)",
  "  --browser-arg ФЛАГ                    дополнительный флаг запуска браузера (для диагностики и тестов)",
  "  --data-dir ПАПКА                       папка данных (профиль браузера живёт в ПАПКА/profile)",
  "  --pause МС                            пауза между источниками (по умолчанию 1500)",
  "  --headless | --headed                 без окна браузера / с окном (на Linux без экрана — без окна)",
  "  --no-window                           не открывать окно приложения (только сервер)",
  "  --no-browser                          только HTTP, браузер не запускать (тесты)",
  "  --no-update                           не проверять обновление при старте",
  "  --no-browser-update                   не скачивать и не обновлять встроенный браузер",
  "  --quiet                               не писать журнал в консоль",
  "  --version | --help",
  "Переменные окружения: FS_BROWSER (как --browser), FS_BROWSER_ARGS (флаги через «|»)."
].join("\n");

// ---- где что лежит --------------------------------------------------------------
// папка данных помощника в профиле пользователя; её можно удалить — тогда
// помощник начнёт с чистым профилем браузера
function dataDir(env){
  env = env || process.env;
  if (process.platform === "win32")
    return path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "you-market-helper");
  if (process.platform === "darwin")
    return path.join(os.homedir(), "Library", "Application Support", "you-market-helper");
  return path.join(env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "you-market-helper");
}

// исполняемый файл по PATH (как which); на Windows — с расширениями из PATHEXT
function whichSync(name){
  const dirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32"
    ? String(process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
  for (const d of dirs){
    for (const x of exts){
      const p = path.join(d, name + x);
      try {
        if (!fs.statSync(p).isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(p, fs.constants.X_OK);
        return p;
      } catch (e){}
    }
  }
  return null;
}

// браузер на Chromium: --browser / FS_BROWSER → браузер по умолчанию (если он
// на Chromium) → стандартные пути → PATH. Обход идёт «лицом» пользователя —
// из его браузера, поэтому браузер по умолчанию имеет преимущество
// все кандидаты браузера на Chromium в системе (для выбора в приложении):
// браузер по умолчанию (если на Chromium) первым, дальше стандартные пути
function browserCandidates(opts){
  opts = opts || {};
  const cands = [];
  const want = opts.browser || process.env.FS_BROWSER;
  if (want) cands.push({ name: "браузер из " + (opts.browser ? "--browser" : "FS_BROWSER"), path: want });
  const def = defaultBrowser();
  // Firefox не водится по CDP — кандидатом на обход не годится (только окно
  // приложения, см. openAppWindow); обход идёт в первом найденном Chromium
  if (def && !def.ff) cands.push({ name: def.name + " (по умолчанию)", path: def.path });
  if (process.platform === "win32"){
    const pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
    pf.forEach((d) => {
      cands.push({ name: "Google Chrome", path: path.join(d, "Google", "Chrome", "Application", "chrome.exe") });
      cands.push({ name: "Microsoft Edge", path: path.join(d, "Microsoft", "Edge", "Application", "msedge.exe") });
    });
    const la = process.env.LOCALAPPDATA;
    if (la){
      cands.push({ name: "Google Chrome", path: path.join(la, "Google", "Chrome", "Application", "chrome.exe") });
      cands.push({ name: "Brave", path: path.join(la, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") });
    }
  } else if (process.platform === "darwin"){
    cands.push({ name: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
               { name: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
               { name: "Chromium", path: "/Applications/Chromium.app/Contents/MacOS/Chromium" },
               { name: "Brave", path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" });
  } else {
    cands.push({ name: "Google Chrome", path: "/opt/google/chrome/google-chrome" },
               { name: "Google Chrome", path: "/usr/bin/google-chrome" },
               { name: "Chromium", path: "/usr/bin/chromium" },
               { name: "Chromium", path: "/usr/bin/chromium-browser" });
  }
  const found = [];
  for (const c of cands){
    try {
      if (!fs.statSync(c.path).isFile()) continue;
      if (!found.some((x) => x.path === c.path)) found.push(c);
    } catch (e){}
  }
  for (const n of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
                   "microsoft-edge", "microsoft-edge-stable", "brave-browser"]){
    const p = whichSync(n);
    if (p && !found.some((x) => x.path === p)) found.push({ name: n, path: p });
  }
  return found;
}

// браузер, которым помощник обходит источники: первый из кандидатов
// (браузер по умолчанию имеет преимущество — обход идёт «лицом» пользователя)
function findBrowser(opts){
  const found = browserCandidates(opts);
  return found.length ? found[0] : null;
}

// браузер по умолчанию в системе, если он на Chromium и его удалось найти.
// Windows — ProgId из реестра (UserChoice http/https), macOS — LSHandlers
// LaunchServices, Linux — xdg-settings; имя маппится на известные пути.
// Firefox по CDP водить нельзя — обход источников всегда идёт в первом
// найденном Chromium, но окно приложения открывается и в Firefox, если он
// стоит браузером по умолчанию (запись с ff: true; журнал честно разделяет)
function defaultBrowser(){
  const map = function(name, path, ff){
    if (!path) return null;
    try { if (fs.statSync(path).isFile()) return { name: name, path: path, ff: !!ff }; } catch (e){}
    return null;
  };
  let id = "";   // что система сказала о браузере по умолчанию
  try {
    if (process.platform === "win32"){
      const out = [];
      for (const scheme of ["https", "http"]){
        const r = spawnSync("reg", ["query",
          "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\" + scheme + "\\UserChoice", "/v", "ProgId"],
          { encoding: "utf8", timeout: 4000 });
        const m = /ProgId\s+REG_SZ\s+(\S+)/.exec(String((r.stdout || "") + (r.stderr || "")));
        if (m) out.push(m[1]);
      }
      id = out.join(" ");
      const pf = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean);
      const la = process.env.LOCALAPPDATA;
      if (/ChromeHTML/i.test(id)){
        const paths = pf.map((d) => path.join(d, "Google", "Chrome", "Application", "chrome.exe"));
        if (la) paths.push(path.join(la, "Google", "Chrome", "Application", "chrome.exe"));
        for (const p of paths){ const c = map("Google Chrome", p); if (c) return c; }
      }
      if (/MSEdgeHTM/i.test(id)){
        for (const d of pf){ const c = map("Microsoft Edge", path.join(d, "Microsoft", "Edge", "Application", "msedge.exe")); if (c) return c; }
      }
      if (/BraveHTML/i.test(id) && la){
        return map("Brave", path.join(la, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
      }
      // Firefox: ProgId вида FirefoxURL-…/Firefox-…; окно приложения — нативно в нём
      if (/Firefox/i.test(id)){
        const paths = pf.map((d) => path.join(d, "Mozilla Firefox", "firefox.exe"));
        if (la) paths.push(path.join(la, "Mozilla Firefox", "firefox.exe"));
        for (const p of paths){ const c = map("Firefox", p, true); if (c) return c; }
      }
      return null;   // прочие не-Chromium по CDP не водятся, окно — адресом ниже
    }
    if (process.platform === "darwin"){
      const r = spawnSync("defaults", ["read", "com.apple.LaunchServices/com.apple.launchservices.secure", "LSHandlers"],
                          { encoding: "utf8", timeout: 4000 });
      const text = String((r.stdout || "") + (r.stderr || ""));
      id = text;
      if (/com\.google\.Chrome/i.test(id)) return map("Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
      if (/com\.microsoft\.edgemac/i.test(id)) return map("Microsoft Edge", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
      if (/com\.brave\.Browser/i.test(id)) return map("Brave", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
      if (/org\.chromium\.Chromium/i.test(id)) return map("Chromium", "/Applications/Chromium.app/Contents/MacOS/Chromium");
      if (/org\.mozilla\.firefox/i.test(id)) return map("Firefox", "/Applications/Firefox.app/Contents/MacOS/firefox", true);
      return null;
    }
    // Linux: имя .desktop файла браузера по умолчанию
    const r = spawnSync("xdg-settings", ["get", "default-web-browser"], { encoding: "utf8", timeout: 4000 });
    id = String(r.stdout || "").trim();
    if (/^google-chrome\.desktop$/.test(id)) return map("Google Chrome", "/opt/google/chrome/google-chrome") || map("Google Chrome", "/usr/bin/google-chrome");
    if (/^chromium(-browser)?\.desktop$/.test(id)) return map("Chromium", "/usr/bin/chromium") || map("Chromium", "/usr/bin/chromium-browser");
    if (/^microsoft-edge(-stable)?\.desktop$/.test(id))
      return map("Microsoft Edge", whichSync("microsoft-edge") || "/usr/bin/microsoft-edge");
    if (/^brave-browser\.desktop$/.test(id)) return map("Brave", whichSync("brave-browser"));
    if (/^firefox(-esr|-bin)?\.desktop$/.test(id))
      return map("Firefox", whichSync("firefox") || whichSync("firefox-esr") || "/usr/bin/firefox", true);
    return null;
  } catch (e){ return null; }
}

// открыть страницу приложения: в браузере по умолчанию (если он на Chromium —
// окном приложения --app, без вкладок и адресной строки). Firefox — обычным
// окном в нём же: приложение — это просто страница, ей CDP не нужен. Обход
// источников при этом всё равно идёт в отдельном профиле первого найденного
// Chromium — журнал честно разделяет, где окно, а где обход
function openAppWindow(url, log){
  const say = log || function(){};
  const chromium = findBrowser();
  const def = defaultBrowser();
  try {
    if (def && def.ff){
      // браузер по умолчанию — Firefox: приложение открываем нативно в нём,
      // а источники обойдём в Chromium (если он есть)
      say("браузер по умолчанию — Firefox: открываю приложение в нём" +
          (chromium ? "; источники обойду в " + chromium.name + " с отдельным профилем" : ""));
      const p = spawn(def.path, ["--new-window", url],
                     { detached: true, stdio: "ignore", windowsHide: false });
      p.on("error", () => {});   // не запустился — ниже откроем адресом
      p.unref();
      return true;
    }
    if (def){
      say("открываю приложение: " + def.name + " (браузер по умолчанию)");
      const p = spawn(def.path, ["--app=" + url, "--no-first-run", "--no-default-browser-check"],
                     { detached: true, stdio: "ignore", windowsHide: false });
      p.on("error", () => {});   // не запустился — ниже откроем адресом
      p.unref();
      return true;
    }
    if (chromium){
      // по умолчанию стоит не-Chromium и не Firefox (Safari и прочие):
      // приложение откроем окном в найденном Chromium — там его можно водить по CDP
      say("браузер по умолчанию не на Chromium — открываю приложение в " + chromium.name);
      const p = spawn(chromium.path, ["--app=" + url, "--no-first-run", "--no-default-browser-check"],
                     { detached: true, stdio: "ignore", windowsHide: false });
      p.on("error", () => {});
      p.unref();
      return true;
    }
  } catch (e){}
  // последняя надежда: отдать адрес системе — откроет в браузере по умолчанию
  try {
    if (process.platform === "win32"){
      spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin"){
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
    say("открыл адрес " + url + " — браузером по умолчанию");
    return true;
  } catch (e){}
  return false;
}

// номер версии браузера до первого запуска; это только для /ping и журнала —
// после первого поиска номер сообщает сам браузер (launchBrowser).
// Linux и macOS — «браузер --version»; Windows — по имени папки версии рядом с
// браузером (…\Application\158.0.8127.89\): chrome.exe --version там ничего не
// печатает, а открывает окно браузера
function versionOfString(s){
  const m = /(\d+\.\d+\.\d+\.\d+)/.exec(String(s || ""));
  return m ? m[1] : "";
}
function dirVersion(exe){
  try {
    const vers = fs.readdirSync(path.dirname(exe)).map(function(n){ return /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(n); })
      .filter(Boolean).map(function(m){ return m.slice(1, 5).map(Number); });
    if (!vers.length) return "";
    vers.sort(function(a, b){ for (let i = 0; i < 4; i++){ if (a[i] !== b[i]) return a[i] - b[i]; } return 0; });
    return vers[vers.length - 1].join(".");
  } catch (e){ return ""; }
}
function browserVersion(p){
  if (process.platform === "win32") return dirVersion(p);
  try {
    const r = spawnSync(p, ["--version"], { encoding: "utf8", timeout: 4000, killSignal: "SIGKILL" });
    return versionOfString(String(r.stdout || "") + String(r.stderr || ""));
  } catch (e){ return ""; }
}

// без окна: Linux без экрана (сервер, контейнер) или ключ --headless
function resolveHeadless(opts){
  if (opts && opts.headless !== null && opts.headless !== undefined) return !!opts.headless;
  return process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}
function isRoot(){
  try { return typeof process.getuid === "function" && process.getuid() === 0; } catch (e){ return false; }
}

// ---- аргументы запуска браузера --------------------------------------------------
// Только то, без чего нельзя: порт отладки, отдельный профиль, без первых
// экранов. Никаких флагов автоматизации — для сайта браузер выглядит как
// обычный Chrome пользователя. Порядок: флаги, последним — about:blank.
function browserArgs(o){
  o = o || {};
  const a = ["--remote-debugging-port=" + o.port, "--user-data-dir=" + o.profile,
             "--no-first-run", "--no-default-browser-check"];
  if (o.headless) a.push("--headless=new", "--disable-gpu", "--window-size=1280,900");
  if (o.root) a.push("--no-sandbox");
  if (o.linux) a.push("--disable-dev-shm-usage");
  // macOS: ключ шифрования печенек — внутри профиля, а не в связке ключей
  // пользователя; иначе браузер с новым профилем спрашивает пароль связки ключей
  if (o.darwin) a.push("--use-mock-keychain");
  if (Array.isArray(o.extra)) o.extra.filter(Boolean).forEach((x) => a.push(x));
  // окно приложения --app: без вкладок и адресной строки — и без пустой вкладки
  // about:blank рядом (с --app она открывается второй вкладкой в том же окне)
  if (o.app) a.push("--app=" + o.app);
  else a.push("about:blank");
  return a;
}

// ---- CDP: встроенный WebSocket Node.js -------------------------------------------
// команды — промисы с таймаутом; события — once(method, sessionId): промис,
// который разрешается параметрами события, а по таймауту или закрытию — null
class Cdp {
  constructor(url){
    this.url = url; this.ws = null; this.nextId = 0;
    this.waiters = new Map(); this.hooks = new Set(); this.closed = false; this.onclose = null;
  }
  open(){
    return new Promise((resolve, reject) => {
      const ws = this.ws = new WebSocket(this.url);
      const timer = setTimeout(() => reject(new Error("браузер не принял соединение отладки за 10 с")), 10000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("не удалось подключиться к браузеру по отладочному каналу")); };
      ws.onmessage = (ev) => this._recv(String(ev.data));
      ws.onclose = () => this._close();
    });
  }
  _recv(text){
    let m;
    try { m = JSON.parse(text); } catch (e){ return; }
    if (m.id !== undefined){
      const w = this.waiters.get(m.id);
      if (!w) return;
      this.waiters.delete(m.id); clearTimeout(w.timer);
      if (m.error) w.reject(new Error(w.method + ": " + (m.error.message || JSON.stringify(m.error))));
      else w.resolve(m.result || {});
      return;
    }
    for (const h of Array.from(this.hooks)){
      if (h.method === m.method && (!h.sessionId || h.sessionId === m.sessionId)){
        this.hooks.delete(h); clearTimeout(h.timer); h.resolve(m.params || {});
      }
    }
  }
  _close(){
    if (this.closed) return;
    this.closed = true;
    for (const w of this.waiters.values()){ clearTimeout(w.timer); w.reject(new Error("браузер закрыл соединение")); }
    this.waiters.clear();
    for (const h of this.hooks){ clearTimeout(h.timer); h.resolve(null); }
    this.hooks.clear();
    if (this.onclose) this.onclose();
  }
  send(method, params, sessionId, timeoutMs){
    if (this.closed) return Promise.reject(new Error("соединение с браузером закрыто"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const msg = { id: id, method: method, params: params || {} };
      if (sessionId) msg.sessionId = sessionId;
      const ms = timeoutMs || 30000;
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(method + ": браузер не ответил за " + Math.round(ms / 1000) + " с"));
      }, ms);
      timer.unref();
      this.waiters.set(id, { resolve: resolve, reject: reject, timer: timer, method: method });
      try { this.ws.send(JSON.stringify(msg)); }
      catch (e){ clearTimeout(timer); this.waiters.delete(id); reject(new Error(method + ": не удалось отправить команду — " + e.message)); }
    });
  }
  once(method, sessionId, timeoutMs){
    return new Promise((resolve) => {
      const h = { method: method, sessionId: sessionId, resolve: resolve, timer: null };
      h.timer = setTimeout(() => { this.hooks.delete(h); resolve(null); }, timeoutMs || 1000);
      h.timer.unref();
      this.hooks.add(h);
    });
  }
}

// ---- запуск и закрытие браузера --------------------------------------------------
function freePort(){
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function stderrTail(s){
  const lines = String(s || "").trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(-3).join(" | ").slice(0, 400);
}
function killProc(proc){ try { proc.kill("SIGTERM"); } catch (e){} }

// закрывает процессы, застрявшие владельцами профиля обхода. Обычный случай:
// Edge с фоновым режимом переживает закрытие окна — процессы остаются, держат
// профиль, и новый запуск молча уходит в handoff (мгновенный выход с кодом 0 и
// пустым stderr). Ищем по двум меткам в командной строке — путь профиля И путь
// файла браузера: чужой браузер пользователя не тронем никогда
function killProfileOwners(profile, exePath){
  const needles = [String(profile || "").toLowerCase(), String(exePath || "").toLowerCase()].filter(Boolean);
  if (!needles.length) return 0;
  const pids = [];
  try {
    if (process.platform === "win32"){
      // PowerShell, а не wmic: wmic удалён в новых сборках Windows 11
      const esc = (s) => s.replace(/'/g, "''");
      const cmd = "Get-CimInstance Win32_Process | ForEach-Object { $c = $_.CommandLine; " +
                  "if ($c) { $c = $c.ToLower(); if ($c.Contains('" + esc(needles[0]) + "')" +
                  (needles[1] ? " -and $c.Contains('" + esc(needles[1]) + "')" : "") +
                  ") { $_.ProcessId } } }";
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", cmd],
                          { encoding: "utf8", timeout: 20000 });
      for (const tok of String(r.stdout || "").split(/\s+/))
        if (/^\d+$/.test(tok)) pids.push(Number(tok));
    } else if (process.platform === "darwin"){
      const r = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8", timeout: 15000 });
      for (const line of String(r.stdout || "").split("\n")){
        const m = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!m) continue;
        const cl = m[2].toLowerCase();
        if (needles.every((n) => cl.includes(n))) pids.push(Number(m[1]));
      }
    } else {
      let ents = [];
      try { ents = fs.readdirSync("/proc"); } catch (e){}
      for (const d of ents){
        if (!/^\d+$/.test(d)) continue;
        try {
          const cl = fs.readFileSync("/proc/" + d + "/cmdline").toString("utf8").toLowerCase();
          if (needles.every((n) => cl.includes(n))) pids.push(Number(d));
        } catch (e){}
      }
    }
  } catch (e){ return 0; }
  let killed = 0;
  for (const pid of pids){
    if (pid === process.pid || pid === process.ppid) continue;
    try {
      if (process.platform === "win32")
        spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { timeout: 10000 });
      else process.kill(pid, "SIGKILL");
      killed++;
    } catch (e){}
  }
  return killed;
}

// spec: { path, name, args, profile, headless, log, startMs, app } →
// { proc, cdp, port, name, version, exited, close() }; startMs — сколько ждать
// порт отладки (по умолчанию START_MS; приёмочный запуск может хотеть своё),
// app — адрес окна приложения --app (вместо пустой вкладки about:blank)
async function launchBrowser(spec){
  let noSandbox = false;
  const startMs = spec.startMs || START_MS;
  for (let attempt = 1; ; attempt++){
    const port = await freePort();
    fs.mkdirSync(spec.profile, { recursive: true });
    const args = browserArgs({ port: port, profile: spec.profile, headless: spec.headless,
                               root: isRoot() || noSandbox, linux: process.platform === "linux",
                               darwin: process.platform === "darwin", app: spec.app, extra: spec.args });
    const proc = spawn(spec.path, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: false });
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr = (stderr + d.toString("utf8")).slice(-6000); });
    proc.on("error", (e) => { stderr += "\nне удалось запустить: " + e.message; });
    const exited = new Promise((resolve) => proc.once("exit", (code, sig) => resolve({ code: code, sig: sig })));
    let ver = null;
    const t0 = Date.now();
    while (Date.now() - t0 < startMs){
      if (proc.exitCode !== null || proc.signalCode !== null) break;
      try {
        const r = await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(700) });
        if (r.ok){ ver = await r.json(); break; }
      } catch (e){}
      await sleep(120);
    }
    if (!ver){
      const info = await Promise.race([exited, sleep(300).then(() => null)]);
      if (!info) killProc(proc);
      const tail = stderrTail(stderr);
      // песочница браузера недоступна в этом окружении (контейнер, сервер,
      // ubuntu 24.04 с запретом user namespaces): пробуем ещё раз без неё.
      // Причина может говорить о себе разными словами, поэтому повтор — при
      // любой первой мгновенной смерти с хоть какой-то строкой в stderr;
      // если дело было не в песочнице, повтор упадёт с той же причиной
      if (info && !noSandbox && tail){
        noSandbox = true;
        spec.log(/sandbox|namespace/i.test(tail)
                 ? "песочница браузера недоступна в этом окружении — запускаю без неё (--no-sandbox)"
                 : "браузер закрылся сразу (" + tail.slice(0, 160) + ") — пробую ещё раз без песочницы (--no-sandbox)");
        continue;
      }
      // мгновенный тихий выход без единой строки в stderr — почти всегда
      // handoff: профиль обхода занят окном от прошлого запуска. Закрываем
      // владельца профиля и пробуем снова — сам, без «закрой и нажми искать»
      if (info && !tail && attempt < 3){
        const killed = killProfileOwners(spec.profile, spec.path);
        spec.log(killed > 0
                 ? "профиль обхода был занят открытым браузером помощника — закрыл (" +
                   killed + (killed === 1 ? " процесс" : " процесса") + "), запускаю снова"
                 : "браузер закрылся сразу и молча — запускаю ещё раз");
        continue;
      }
      if (info)
        throw new Error("браузер закрылся при запуске" + (tail ? " — " + tail :
                        " (" + (info.code === null ? "сигнал " + info.sig : "код " + info.code) + ")") +
                        ". Если открыт браузер с профилем помощника, закрой его и нажми «искать» снова");
      throw new Error("браузер не открыл порт отладки за " + Math.round(startMs / 1000) + " с" +
                      (tail ? " — " + tail : ""));
    }
    // журнал: «запускаю браузер» — только про реально поднявшийся браузер;
    // неудавшиеся попытки честно описаны своими строками выше
    spec.log("запускаю браузер (" + spec.name + ", " + (spec.headless ? "без окна" : "с окном") +
             (noSandbox ? ", без песочницы" : "") + ")");
    const cdp = new Cdp(ver.webSocketDebuggerUrl);
    try { await cdp.open(); }
    catch (e){ killProc(proc); throw e; }
    const handle = {
      proc: proc, cdp: cdp, port: port, name: spec.name, version: String(ver.Browser || ""), exited: exited, dead: false,
      close: async function(){
        try { await cdp.send("Browser.close", {}, null, 2000); } catch (e){}
        if (!(await Promise.race([exited, sleep(CLOSE_MS).then(() => null)]))){
          killProc(proc);
          await Promise.race([exited, sleep(2000)]);
        }
      }
    };
    cdp.onclose = () => { handle.dead = true; };
    return handle;
  }
}

// профиль обхода у каждого браузера свой: Edge и Chrome не делят один каталог —
// чужой профиль браузеры мигрируют по-своему, и смена браузера в приложении не
// должна ломать поиск. Имя профиля — от файла браузера: msedge, chrome, brave…
function profileDirOf(opts, b){
  const base = path.basename(String((b && b.path) || "default")).replace(/\.exe$/i, "");
  const slug = base.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase().slice(0, 24) || "default";
  return path.join(opts.dataDir || dataDir(), "profile-" + slug);
}

// прогрев браузера при первом старте помощника: первый запуск с чистым
// профилем (Edge/Chrome создают профиль, антивирус проверяет файл, догоняют
// обновления) не успевает уложиться в лимит источника — «поиск зарабатывает со
// второго раза». Запускаем браузер один раз сразу, до первого «искать».
// Прогреваем только пустой профиль и БЕЗ ОКНА: всплывающее окно браузера при
// старте приложения не нужно никому, а профиль создаётся и так
function warmupBrowser(H){
  const log = H.log;
  return (async function(){
    try {
      fs.mkdirSync(H.profileDir, { recursive: true });
      if (fs.readdirSync(H.profileDir).length > 0) return;   // профиль уже живой
      log("первый запуск " + H.browser.name + ": прогреваю профиль обхода (без окна)…");
      const b = await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                      profile: H.profileDir, headless: true, log: log });
      await b.close();
      log("профиль " + H.browser.name + " прогрет — к «искать» браузер готов");
    } catch (e){
      log("прогрев не удался (" + e.message + ") — попробую прямо в поиске", "warn");
    }
  })();
}

// ---- окружение встроенного браузера (Chrome for Testing) ---------------------------
// Помощник владеет браузером целиком: сам скачивает закреплённую версию Chrome
// for Testing с официальных эндпоинтов Google, сам распаковывает архив (zip —
// без зависимостей, на zlib) и сам решает, какую версию считать основной.
// Версии живут в ПАПКА_ДАННЫХ/browser/<версия>/, решение — в installed.json:
// текущая, предыдущая (для откката) и счётчик неудач запуска, который переживает
// перезапуск помощника. Подмена атомарная: сначала распаковка в служебную
// папку, потом один rename — работающая версия никогда не меняется под ногами.
// Версия назначается текущей только после приёмочного запуска; не запустившаяся
// дважды подряд — откат на предыдущую. Никакого перераспространения: скачиваем
// сами, по HTTPS, только с двух адресов — манифест версии и архив
const CFT_MANIFEST_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json";
const CFT_DOWNLOAD_BASE = "https://storage.googleapis.com/chrome-for-testing-public";
const CFT_PLATFORMS = ["win64", "mac-arm64", "mac-x64", "linux64"];
const BROWSER_DIR = "browser";                    // подпапка встроенного браузера в папке данных
const DL_MAX_BYTES = 400 * 1024 * 1024;            // архив Chrome для одной платформы меньше 400 МБ
const DL_MIN_BYTES = 40 * 1024 * 1024;             // …и больше 40 МБ; меньше — это не Chrome
const ZIP_MAX_ENTRIES = 20000;                    // в архиве Chrome столько файлов не наберётся
const ZIP_MAX_TOTAL = 2 * 1024 * 1024 * 1024;      // распакованный Chrome ≈ 0,5 ГБ

// платформа Chrome for Testing для этой системы; null — сборки нет (win32-x86,
// linux-arm и прочие) — помощник останется на системном Chromium
function cftPlatform(os, arch){
  os = os || process.platform; arch = arch || process.arch;
  if (os === "win32") return arch === "ia32" ? null : "win64";
  if (os === "darwin") return arch === "arm64" ? "mac-arm64" : "mac-x64";
  if (os === "linux") return arch === "x64" ? "linux64" : null;
  return null;
}

// адрес архива версии. Адрес собираем сами, а не берём из манифеста: он
// детерминированный, а подставлять в адрес что-то из сети нельзя. version —
// строго четыре числа, платформа — из списка (база — только официальная)
function cftArchiveUrl(version, platform, base){
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(String(version || "")))
    throw new Error("версия Chrome for Testing — четыре числа (например 158.0.8127.88)");
  if (!CFT_PLATFORMS.includes(platform))
    throw new Error("платформа Chrome for Testing — одна из " + CFT_PLATFORMS.join(", "));
  return (base || CFT_DOWNLOAD_BASE) + "/" + version + "/" + platform + "/chrome-" + platform + ".zip";
}

// стабильная версия Chrome for Testing из манифеста (формата
// { channels: { Stable: { version: "158.0.8127.88", … } } }); null — манифест
// недоступен или непонятен: сети нет — попробуем в следующий раз, не ошибка
async function cftStableVersion(o){
  o = o || {};
  try {
    const r = await (o.fetchImpl || fetch)(o.url || CFT_MANIFEST_URL,
      { redirect: "follow", signal: AbortSignal.timeout(o.timeoutMs || 15000) });
    if (!r.ok) return null;
    const j = await r.json();
    const v = j && j.channels && j.channels.Stable && j.channels.Stable.version;
    return /^\d+\.\d+\.\d+\.\d+$/.test(String(v || "")) ? String(v) : null;
  } catch (e){ return null; }
}

// CRC-32 (IEEE, как в zip): таблица считается один раз
const ZIP_CRC_TABLE = (function(){
  const t = new Array(256);
  for (let n = 0; n < 256; n++){
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function zipCrc32(buf){
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = ZIP_CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// ---- zip без зависимостей ----------------------------------------------------------
// Формат читаем с конца: запись конца оглавления → само оглавление → локальные
// записи файлов. Честные архивы Chrome содержат deflate и хранение без сжатия;
// целостность — CRC32 каждого файла из оглавления (свёртывается после
// распаковки). Защита: лимит записей и общего объёма (zip-бомба), имена —
// только относительные пути внутрь destDir без «..», дисков Windows и ссылок
// посреди пути (zip-slip: запись через ссылку мимо destDir)
function zipFindEOCD(buf){
  if (buf.length < 22) throw new Error("архив слишком мал — это не zip");
  for (let i = buf.length - 22; i >= 0; i--){
    if (buf.readUInt32LE(i) === 0x06054b50 &&
        i + 22 + buf.readUInt16LE(i + 20) === buf.length) return i;
  }
  throw new Error("не нашёл конца оглавления zip — файл битый");
}

function unzipSync(buf, destDir, o){
  o = o || {};
  const maxEntries = o.maxEntries || ZIP_MAX_ENTRIES;
  const maxTotal = o.maxTotal || ZIP_MAX_TOTAL;
  const eocd = zipFindEOCD(buf);
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  if (count === 0xFFFF || at === 0xFFFFFFFF)
    throw new Error("zip64 не поддерживается — архив Chrome таким не бывает");
  if (count > maxEntries) throw new Error("в архиве слишком много файлов (" + count + ")");
  fs.mkdirSync(destDir, { recursive: true });
  let files = 0, dirs = 0, total = 0;
  for (let n = 0; n < count; n++){
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50)
      throw new Error("оглавление zip оборвалось — файл битый");
    const method = buf.readUInt16LE(at + 10);
    const flags = buf.readUInt16LE(at + 8);
    const crc = buf.readUInt32LE(at + 16);
    const csize = buf.readUInt32LE(at + 20);
    const usize = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commLen = buf.readUInt16LE(at + 32);
    const mode = (buf.readUInt32LE(at + 38) >>> 16) & 0xFFFF;   // права unix — в старших 16 битах
    const off = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString(flags & 0x800 ? "utf8" : "latin1");
    at += 46 + nameLen + extraLen + commLen;
    if ([csize, usize, off].some((x) => x === 0xFFFFFFFF))
      throw new Error("zip64 не поддерживается — архив Chrome таким не бывает");
    if (name.includes("\0") || name.includes("\\") || name.startsWith("/"))
      throw new Error("запрещённый путь в архиве: " + name);
    const parts = name.split("/").filter((p) => p !== "" && p !== ".");
    if (parts.some((p) => p === ".." || /^[a-zA-Z]:$/.test(p)))
      throw new Error("запрещённый путь в архиве: " + name);
    if (!parts.length){                       // пустое имя или «./» — безвредная запись
      if (name.endsWith("/")) continue;
      throw new Error("запрещённый путь в архиве: " + name);
    }
    const dest = path.join(destDir, ...parts);
    const isDir = name.endsWith("/") || (mode & 0xF000) === 0x4000;
    if (isDir){ fs.mkdirSync(dest, { recursive: true }); dirs++; continue; }
    if (method !== 0 && method !== 8) throw new Error("неизвестное сжатие в архиве (метод " + method + ") — " + name);
    total += usize;
    if (total > maxTotal) throw new Error("архив распаковывается больше лимита (" + maxTotal + " байт)");
    // длины заголовка в оглавлении нет — берём из локальной записи (extra бывает другой)
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50)
      throw new Error("локальная запись zip не найдена — файл битый");
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(start, start + csize);
    if (raw.length !== csize) throw new Error("файл в архиве оборван — " + name);
    const data = method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw);
    if (data.length !== usize) throw new Error("размер файла не сходится с оглавлением — " + name);
    if (zipCrc32(data) !== crc) throw new Error("контрольная сумма не сходится — " + name);
    // ни одна папка пути не может быть ссылкой: вредоносный архив мог бы
    // направить запись мимо destDir (ссылку на «/etc», а затем файл внутрь)
    let cur = destDir;
    for (const part of parts.slice(0, -1)){
      cur = path.join(cur, part);
      let st = null;
      try { st = fs.lstatSync(cur); } catch (e){}
      if (st && st.isSymbolicLink()) throw new Error("папка пути — ссылка, запись запрещена: " + name);
    }
    if ((mode & 0xF000) === 0xA000){          // ссылка: цель — содержимое записи
      fs.symlinkSync(data.toString("utf8"), dest);
      files++;
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    if (process.platform !== "win32" && mode & 0o777){ try { fs.chmodSync(dest, mode & 0o777); } catch (e){} }
    files++;
  }
  return { files: files, dirs: dirs, total: total };
}

// скачивание файла на диск потоком — большие архивы не собираются в память.
// Лимит сверяется и с заголовком Content-Length, и с фактическими байтами;
// что-то не сошлось или оборвалось — служебный файл удаляется, папка чистая
async function downloadFile(url, destPath, o){
  o = o || {};
  const maxBytes = o.maxBytes || DL_MAX_BYTES;
  const f = o.fetchImpl || fetch;
  const r = await f(url, { redirect: "follow", signal: o.timeoutMs ? AbortSignal.timeout(o.timeoutMs) : undefined });
  if (!r.ok) throw new Error("скачивание не удалось: сервер ответил " + r.status);
  const len = parseInt(String((r.headers && r.headers.get && r.headers.get("content-length")) || "0"), 10) || 0;
  if (len && len > maxBytes) throw new Error("файл больше лимита (" + len + " байт) — это не архив Chrome");
  const tmp = destPath + ".part";
  try {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const bytes = await new Promise(function(resolve, reject){
      const out = fs.createWriteStream(tmp);
      const fail = function(e){ try { out.destroy(); } catch (x){} reject(e); };
      let body = r.body;
      if (body && typeof body.pipe !== "function" && Readable.fromWeb){
        try { body = Readable.fromWeb(body); } catch (e){ body = null; }
      }
      if (body && typeof body.pipe === "function"){
        let got = 0;
        body.on("data", function(d){
          got += d.length;
          if (got > maxBytes) return fail(new Error("файл превысил лимит на ходу (" + maxBytes + " байт)"));
          if (o.onProgress) o.onProgress(got, len);
        });
        body.on("error", fail);
        out.on("error", fail);
        out.on("finish", function(){ resolve(got); });
        body.pipe(out);
      } else if (body != null){
        const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
        if (buf.length > maxBytes) return fail(new Error("файл больше лимита (" + buf.length + " байт)"));
        if (o.onProgress) o.onProgress(buf.length, len || buf.length);
        out.end(buf, function(){ resolve(buf.length); });
      } else fail(new Error("ответ без тела"));
    });
    if (o.expectedBytes && bytes !== o.expectedBytes)
      throw new Error("размер не сошёлся: обещали " + o.expectedBytes + ", скачалось " + bytes);
    if (o.minBytes && bytes < o.minBytes)
      throw new Error("файл меньше " + o.minBytes + " байт — это не архив Chrome");
    fs.renameSync(tmp, destPath);
    return { bytes: bytes, total: len || bytes };
  } catch (e){
    try { fs.unlinkSync(tmp); } catch (x){}
    throw e;
  }
}

// окружение встроенного браузера: скачать, распаковать, принять решение,
// откатиться. probe — приёмочный запуск (по умолчанию настоящий, см.
// probeBrowser; тесты подменяют). Когда скачивать и как часто проверять
// манифест — решает автообновление (следующая веха), окружение только умеет
function createBrowserEnv(o){
  o = o || {};
  const log = o.log || function(){};
  const osName = o.os || process.platform;
  const platform = o.platform != null ? o.platform : cftPlatform(o.os, o.arch);
  const dir = path.join(o.dataDir || dataDir(), BROWSER_DIR);
  const stateFile = path.join(dir, "installed.json");
  const exeName = osName === "win32" ? "chrome.exe" : "chrome";

  function readState(){
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return { current: String(j.current || ""), previous: String(j.previous || ""),
               fails: (j.fails | 0), failedVersion: String(j.failedVersion || ""),
               // каденция автообновления: когда проверяли манифест и когда стала
               // текущей установленная версия; настройка «обновлять автоматически».
               // Метки времени — миллисекунды: |0 обрезал бы их до мусора
               checkedAt: Number(j.checkedAt) || 0, currentAt: Number(j.currentAt) || 0,
               autoUpdate: j.autoUpdate === undefined ? true : !!j.autoUpdate };
    } catch (e){
      return { current: "", previous: "", fails: 0, failedVersion: "",
               checkedAt: 0, currentAt: 0, autoUpdate: true };
    }
  }
  function writeState(s){
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(s));
  }
  // у архива Chrome for Testing корневая папка chrome-<платформа>, в ней сам браузер
  function exeOf(version){ return path.join(dir, version, "chrome-" + platform, exeName); }
  function hasVersion(version){
    try { return fs.statSync(exeOf(version)).isFile(); } catch (e){ return false; }
  }
  // установленная версия: решение installed.json плюс файл на месте
  function installed(){
    if (!platform) return null;
    const s = readState();
    if (s.current && hasVersion(s.current)) return { version: s.current, exe: exeOf(s.current) };
    return null;
  }
  async function fetchStable(){
    return await cftStableVersion({ url: o.manifestUrl, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs });
  }
  // скачать и распаковать версию (уже скачанная — не трогаем). Пока не
  // «принята» — текущей не становится: решение принимает accept()
  async function download(version, onProgress){
    if (!platform) throw new Error("для этой системы нет сборки Chrome for Testing");
    if (hasVersion(version)) return { version: version, exe: exeOf(version), already: true };
    const url = cftArchiveUrl(version, platform, o.urlBase);
    const zipPath = path.join(dir, ".download-" + version + ".zip");
    const tmpDir = path.join(dir, ".unpack-" + version);
    try {
      log("встроенный браузер: скачиваю Chrome " + version + " (" + platform + ")…");
      const d = await downloadFile(url, zipPath, {
        maxBytes: o.maxBytes || DL_MAX_BYTES,
        minBytes: o.minBytes != null ? o.minBytes : DL_MIN_BYTES,
        onProgress: onProgress, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs
      });
      log("встроенный браузер: скачал " + Math.round(d.bytes / 1048576) + " МБ — распаковываю…");
      const r = unzipSync(fs.readFileSync(zipPath), tmpDir);
      const want = path.join(tmpDir, "chrome-" + platform, exeName);
      if (!fs.existsSync(want)) throw new Error("в архиве нет браузера (chrome-" + platform + "/" + exeName + ") — это не Chrome for Testing");
      fs.renameSync(tmpDir, path.join(dir, version));
      log("встроенный браузер: Chrome " + version + " распакован (" + r.files + " файлов) — проверяю запуском");
      return { version: version, exe: exeOf(version), files: r.files, bytes: r.total };
    } finally {
      try { fs.unlinkSync(zipPath); } catch (e){}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e){}
    }
  }
  // приёмочный запуск: версия назначается текущей, только если браузер в ней
  // запустился. Две неудачи подряд — сломавшийся кандидат удаляется, а текущая
  // версия остаётся как была; если сломалась сама текущая — возврат на
  // предыдущую. Счётчик живёт в installed.json и переживает перезапуск
  async function accept(version, probe){
    if (!hasVersion(version)) throw new Error("версия " + version + " не скачана — сначала download()");
    const s = readState();
    const okRun = await (probe || o.probe || probeBrowser)(exeOf(version), { log: log });
    if (okRun){
      const prev = s.current === version ? s.previous
                  : (s.current && hasVersion(s.current) ? s.current : "");
      writeState({ current: version, previous: prev, fails: 0, failedVersion: "",
                   checkedAt: s.checkedAt, currentAt: Date.now(), autoUpdate: s.autoUpdate });
      prune();
      if (s.current !== version)
        log("встроенный браузер: Chrome " + version + " принял запуск — теперь он основной" +
            (prev ? " (прежний " + prev + " — запасной)" : ""));
      return true;
    }
    const fails = (s.failedVersion === version ? s.fails : 0) + 1;
    if (fails >= 2){
      fs.rmSync(path.join(dir, version), { recursive: true, force: true });
      if (version === s.current && s.previous && hasVersion(s.previous)){
        writeState({ current: s.previous, previous: "", fails: 0, failedVersion: "",
                     checkedAt: s.checkedAt, currentAt: s.currentAt, autoUpdate: s.autoUpdate });
        log("встроенный браузер: Chrome " + version + " не запустился дважды — откат на " + s.previous, "warn");
      } else if (version === s.current){
        writeState({ current: "", previous: "", fails: 0, failedVersion: "",
                     checkedAt: s.checkedAt, currentAt: 0, autoUpdate: s.autoUpdate });
        log("встроенный браузер: Chrome " + version + " не запустился дважды — подходящей версии нет", "warn");
      } else {
        writeState({ current: s.current, previous: s.previous, fails: 0, failedVersion: "",
                     checkedAt: s.checkedAt, currentAt: s.currentAt, autoUpdate: s.autoUpdate });
        log("встроенный браузер: Chrome " + version + " не запустился дважды — версия удалена, остаюсь на " +
            (s.current || "системном браузере"), "warn");
      }
      return false;
    }
    writeState({ current: s.current, previous: s.previous, fails: fails, failedVersion: version,
                 checkedAt: s.checkedAt, currentAt: s.currentAt, autoUpdate: s.autoUpdate });
    log("встроенный браузер: Chrome " + version + " не принял запуск (попытка " + fails + " из 2)", "warn");
    return false;
  }
  // манифест проверен сейчас — неделя до следующей проверки (вызывает
  // автообновление после успешной проверки)
  function noteChecked(){
    const s = readState();
    writeState({ current: s.current, previous: s.previous, fails: s.fails, failedVersion: s.failedVersion,
                 checkedAt: Date.now(), currentAt: s.currentAt, autoUpdate: s.autoUpdate });
  }
  // настройка в приложении: обновлять ли встроенный браузер автоматически
  function setAutoUpdate(on){
    const s = readState();
    writeState({ current: s.current, previous: s.previous, fails: s.fails, failedVersion: s.failedVersion,
                 checkedAt: s.checkedAt, currentAt: s.currentAt, autoUpdate: !!on });
    return !!on;
  }
  // на диске — текущая и предыдущая версии, остальное убираем
  function prune(){
    const s = readState();
    const keep = [s.current, s.previous].filter(Boolean);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e){}
    for (const n of names)
      if (/^\d+\.\d+\.\d+\.\d+$/.test(n) && !keep.includes(n))
        fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  }
  function status(){
    const s = readState();
    return { current: installed() ? s.current : "", previous: s.previous,
             platform: platform || null, fails: s.fails, failedVersion: s.failedVersion, dir: dir,
             checkedAt: s.checkedAt, currentAt: s.currentAt, autoUpdate: s.autoUpdate };
  }
  return { installed: installed, fetchStable: fetchStable, download: download, accept: accept,
           status: status, exeOf: exeOf, noteChecked: noteChecked, setAutoUpdate: setAutoUpdate, dir: dir };
}

// приёмочный запуск версии: браузер поднимается без окна, с одноразовым
// профилем во временной папке, и закрывается — порт отладки ответил, значит
// бинарнику можно верить. Не-браузер падает быстро и честно — false
async function probeBrowser(exe, o){
  o = o || {};
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-probe-"));
  try {
    const b = await launchBrowser({ path: exe, name: "Chrome (встроенный)", profile: profile,
                                    headless: true, log: o.log || function(){}, startMs: o.startMs });
    await b.close();
    return true;
  } catch (e){
    return false;
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (x){}
  }
}

// ---- сбор на странице ------------------------------------------------------------
// та же функция, что в закладке: FSBridge.collect() → buildPayload(); в JSON,
// потому что CDP возвращает значение как примитив
const COLLECT_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, url: location.href, wd: navigator.webdriver, " +
                     "p: window.FSBridge.buildPayload(window.FSBridge.collect()) }); } " +
                     "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";

async function evaluate(cdp, sessionId){
  const r = await cdp.send("Runtime.evaluate", { expression: COLLECT_EXPR, returnByValue: true }, sessionId, 15000);
  const v = r.result && r.result.value;
  if (r.exceptionDetails || typeof v !== "string") throw new Error("страница не ответила на сбор данных");
  const j = JSON.parse(v);
  if (!j.ok) throw new Error("сбор на странице: " + j.error);
  return j;   // { url, p }
}
function score(p){
  return (p.items ? p.items.length : 0) + (p.ai && p.ai.text ? 2 : 0);
}

// один источник: навигация → ожидание загрузки → опрос collect() → лучший отчёт.
// Опрос начинается сразу: результаты могут появиться раньше события load, а
// после load страница может дорисовывать выдачу ещё секунду-две
async function visitSource(b, sessionId, src, job){
  const t0 = Date.now(), cdp = b.cdp;
  let loadedAt = 0;
  cdp.once("Page.loadEventFired", sessionId, NAV_MS + 5000).then((p) => { if (p) loadedAt = Date.now(); });
  let nav;
  try { nav = await cdp.send("Page.navigate", { url: src.url }, sessionId, 20000); }
  catch (e){
    if (job.cancelled) return { state: "err", error: "отменено", ms: Date.now() - t0 };
    if (b.dead) return { state: "err", error: "браузер закрылся", ms: Date.now() - t0 };
    return { state: "err", error: "навигация: " + e.message, ms: Date.now() - t0 };
  }
  if (job.cancelled) return { state: "err", error: "отменено", ms: Date.now() - t0 };
  if (nav.errorText) return { state: "err", error: "сеть: " + nav.errorText, ms: Date.now() - t0 };
  let best = null, bestUrl = "", goodSince = 0, lastErr = "";
  let prevLen = -1, stillSince = 0, wd = null;
  while (Date.now() - t0 < NAV_MS && !job.cancelled && !b.dead){
    let j = null;
    try { j = await evaluate(cdp, sessionId); lastErr = ""; }
    catch (e){ lastErr = e.message; }
    if (j){
      wd = j.wd;
      const hLen = String(j.p.html || "").length;
      // страница может дозревать: парсер стоял на скрипте в голове (медленная
      // сеть, капча), первый опрос взял огрызок — при том же счёте берём более
      // полный документ, а не первый срез
      if (!best || score(j.p) > score(best) ||
          (score(j.p) === score(best) && hLen > String(best.html || "").length)){ best = j.p; bestUrl = j.url; }
      goodSince = (score(best) >= GOOD_ITEMS) ? (goodSince || Date.now()) : 0;
      // после загрузки страница без результатов, которая не меняется (капча,
      // согласие, пустая выдача), — ждать нечего; но выдачу, которую страница
      // дорисовывает чуть позже (изменилась длина html — счётчик заново),
      // ещё успеваем подобрать
      const len = j.p.items.length ? -1 : hLen;
      if (loadedAt && score(best) === 0 && len === prevLen){ stillSince = stillSince || Date.now(); }
      else stillSince = 0;
      prevLen = len;
      if (stillSince && Date.now() - stillSince >= STILL_MS) break;
    }
    if (goodSince && Date.now() - goodSince >= SETTLE_MS) break;
    if (loadedAt && Date.now() - loadedAt > AFTER_LOAD_MS) break;
    await sleep(POLL_MS);
  }
  const ms = Date.now() - t0;
  if (job.cancelled) return { state: "err", error: "отменено", ms: ms };
  // сессия умерла на источнике: частичный отчёт нечестен — источник будет
  // пройден заново после перезапуска (runJob)
  if (b.dead) return { state: "err", error: "браузер закрылся", ms: ms };
  if (!best) return { state: "err", error: lastErr || "страница не загрузилась за " + Math.round(NAV_MS / 1000) + " с", ms: ms };
  if (!loadedAt && !score(best))
    return { state: "err", error: "страница не загрузилась за " + Math.round(NAV_MS / 1000) + " с", ms: ms };
  return { state: "ok", payload: best, url: bestUrl, items: best.items.length, ms: ms, loaded: !!loadedAt, webdriver: wd };
}

function describeResult(r){
  if (r.state === "ok") return r.items + " результатов за " + (r.ms / 1000).toFixed(1) + " с";
  return "не вышло (" + (r.ms / 1000).toFixed(1) + " с) — " + r.error;
}

// ---- проверка запроса /search ------------------------------------------------------
//.sources: [{ id, url }] — адрес обязан принадлежать источнику с этим id
//(та же таблица хостов, что в bridge-lib.js); не более MAX_SOURCES
function validateSearch(body){
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "тело запроса — объект JSON" };
  const sid = String(body.sid == null ? "" : body.sid);
  if (!SID_RE.test(sid)) return { error: "sid — 1–64 знака [A-Za-z0-9_-]" };
  const q = String(body.q == null ? "" : body.q).slice(0, 500);
  if (!Array.isArray(body.sources) || !body.sources.length) return { error: "sources — непустой массив" };
  if (body.sources.length > MAX_SOURCES) return { error: "источников не больше " + MAX_SOURCES };
  const sources = [], seen = {};
  for (const s of body.sources){
    const id = String((s && s.id) || ""), url = String((s && s.url) || "");
    if (!SOURCE_IDS.includes(id)) return { error: "источник «" + id + "» помощнику не известен" };
    if (seen[id]) continue;                       // тот же источник дважды — один раз
    seen[id] = 1;
    let u;
    try { u = new URL(url); } catch (e){ return { error: id + ": адрес не разбирается" }; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return { error: id + ": адрес не http(s)" };
    if (u.username || u.password) return { error: id + ": адрес с логином и паролем не принимается" };
    if (bridge().detectSrcFromHost(u.hostname) !== id)
      return { error: id + ": адрес не принадлежит этому источнику (" + u.hostname + ")" };
    sources.push({ id: id, url: u.href.slice(0, 4000) });
  }
  if (!sources.length) return { error: "sources — непустой массив" };
  return { sid: sid, q: q, sources: sources };
}

// ---- помощник: HTTP API + очередь поисков ------------------------------------------
function createHelper(opts){
  opts = Object.assign({ port: DEFAULT_PORT, host: "127.0.0.1", origins: [], browser: null, browserArgs: [],
                         headless: null, dataDir: null, pause: 1500, quiet: false, noBrowser: false,
                         noUpdate: false, noBrowserUpdate: false, latestUrl: null,
                         // внутренние ручки для тестов (как latestUrl): включить
                         // автообновление без сборки, подменить адрес манифеста,
                         // архивов и приёмочный запуск
                         browserAutoUpdate: false, browserManifestUrl: null, browserUrlBase: null,
                         browserProbe: null, browserMinBytes: null }, opts || {});
  const B = BUILD_INFO;
  const origins = [B.site].concat(opts.origins).filter(Boolean);
  const latestUrl = opts.latestUrl || LATEST_URL;
  const lines = [];
  // постоянный журнал в файле: живёт между запусками — его можно скопировать
  // и прислать для отладки. Файл обрезается до хвоста, чтобы папка данных
  // не росла бесконечно; если файл недоступен — журнал в памяти остаётся
  const LOG_FILE = path.join(opts.dataDir || dataDir(), "helper.log");
  const LOG_KEEP_BYTES = 96 * 1024;        // хвост, который оставляем при обрезке
  const LOG_TRIM_BYTES = 256 * 1024;      // больше этого — обрезаем
  let logFileOk = true;
  const fileLog = {
    append: function(s){
      if (!logFileOk) return;
      try {
        try { fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true }); } catch (e){}
        let st = null;
        try { st = fs.statSync(LOG_FILE); } catch (e){}
        if (st && st.size > LOG_TRIM_BYTES){
          // оставить хвост целиком, начав с целой строки (первую рваную выкидываем)
          const buf = fs.readFileSync(LOG_FILE);
          let cut = buf.length - LOG_KEEP_BYTES;
          while (cut < buf.length && buf[cut] !== 0x0A) cut++;
          fs.writeFileSync(LOG_FILE, buf.subarray(Math.min(cut + 1, buf.length)));
        }
        fs.appendFileSync(LOG_FILE, s + "\n");
      } catch (e){ logFileOk = false; }
    },
    tail: function(n){
      try { return fs.readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean).slice(-(n || 150)); }
      catch (e){ return null; }
    },
    file: function(){ return logFileOk ? LOG_FILE : ""; }
  };
  const log = function(msg, cls){
    // файл — с датой (живёт между днями), кольцо и консоль — только время
    const d = new Date(), p2 = (x) => String(x).padStart(2, "0");
    const date = d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());
    fileLog.append("[" + date + " " + time() + "] " + msg);
    const s = "[" + time() + "] " + msg;
    // try: на Windows исполняемый файл собран с GUI-подсистемой (без окна консоли)
    // — при запуске двойным щелчком писать в консоль некуда, и это не ошибка
    if (!opts.quiet){ try { (cls === "warn" ? console.error : console.log)(s); } catch (e){} }
    lines.push({ t: Date.now(), s: s, cls: cls || "" });
    if (lines.length > 200) lines.shift();   // недавние события — для /status и /log
  };
  const headless = resolveHeadless(opts);
  // все найденные системные браузеры (первый — рабочий; список уезжает в /ping
  // для выбора в приложении), без браузера (тесты) — пустой список
  const browsers = opts.noBrowser ? [] : browserCandidates(opts);
  // встроенный браузер (Chrome for Testing): установлен и не выбран вручную —
  // он основной: помощник владеет бинарником и профилем целиком, один браузер
  // живёт всю сессию (окно --app + обход фоновыми вкладками). Ручной выбор
  // (--browser, FS_BROWSER) важнее; в /ping встроенный — первый пункт списка
  const env = opts.noBrowser ? null : createBrowserEnv({ dataDir: opts.dataDir || dataDir(), log: log,
                                                          manifestUrl: opts.browserManifestUrl,
                                                          urlBase: opts.browserUrlBase,
                                                          minBytes: opts.browserMinBytes,
                                                          probe: opts.browserProbe });
  const emb = (!opts.noBrowser && !opts.browser && env) ? env.installed() : null;
  const useEmbedded = !!emb;
  const found = useEmbedded
    ? { name: "Chrome (встроенный)", path: emb.exe, version: emb.version, embedded: true }
    : (browsers.length ? browsers[0] : null);
  // профиль сессии встроенного браузера: один на окно и обход, живёт в папке данных
  const appProfile = path.join(opts.dataDir || dataDir(), "browser-profile");
  const H = {
    opts: opts, log: log, headless: headless,
    browser: found ? { name: found.name, path: found.path,
                       version: found.embedded ? found.version : browserVersion(found.path),
                       embedded: !!found.embedded } : null,
    browsers: (useEmbedded ? [{ name: "Chrome (встроенный)", path: emb.exe, version: emb.version, embedded: true }] : [])
              .concat(browsers),
    profileDir: useEmbedded ? appProfile : profileDirOf(opts, found),
    inject: null, update: null,
    jobs: new Map(), order: [], current: null, chain: Promise.resolve(),
    server: null, port: null, listening: false, startedAt: 0, lines: lines,
    // окно приложения: открыли сами / страница приложения дышит / когда дышала последний раз
    ui: { opened: false, seen: false, last: 0 },
    start: start, stop: stop, startJob: startJob, cancelJob: cancelJob, ping: ping, jobView: jobView,
    startAppWindow: startAppWindow
  };

  // ---- сессия встроенного браузера (режим embedded) ---------------------------------
  // Один встроенный Chrome на всю сессию: окно --app открывается вместе с
  // приложением и держит браузер, пока открыто; обход источников — фоновые
  // вкладки того же браузера (Target.createTarget). Между поисками ничего не
  // перезапускается — профиль не может оказаться занят, handoff невозможен.
  // Без окна (headless-система, --no-window) браузер поднимается без головы к
  // первому поиску и живёт до остановки. Смерть окна в середине поиска поиск не
  // роняет: браузер перезапускается без головы и доходит оставшиеся источники
  let appB = null;         // живая сессия (handle launchBrowser с полем session)
  let appWindow = false;   // сессия поднята окном --app
  function appAlive(){
    return !!(appB && !appB.dead && appB.proc.exitCode === null && appB.proc.signalCode === null);
  }
  async function launchApp(withWindow){
    const b = await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                    profile: H.profileDir, headless: !withWindow,
                                    app: withWindow ? "http://127.0.0.1:" + (H.port || opts.port) + "/" : null,
                                    log: log });
    b.session = true;
    return b;
  }
  // окно приложения: поднимается при старте (main), живёт всю сессию
  async function startAppWindow(){
    if (appAlive()) return appB;
    try {
      appB = await launchApp(true);
      appWindow = true;
      H.ui.opened = true;
      log("встроенный браузер: окно приложения открыто — обход пойдёт вкладками того же браузера");
    } catch (e){
      appB = null; appWindow = false;
      log("встроенный браузер не открыл окно приложения (" + e.message + ") — обойдусь без окна", "warn");
    }
    return appB;
  }
  // сессия для поиска: жива — она; умерла (закрыли окно) — без головы заново
  async function ensureApp(){
    if (appAlive()) return appB;
    if (appB)
      log("встроенный браузер закрылся" + (appWindow ? " вместе с окном приложения" : "") +
          " — перезапускаю без головы, дохожу источники", "warn");
    appB = await launchApp(false);
    appWindow = false;
    return appB;
  }
  // наш браузер закрываем сами: ни окно, ни сессию не бросаем осиротевшими
  async function closeApp(){
    const b = appB;
    appB = null; appWindow = false;
    if (b){ try { await b.close(); } catch (e){} }
  }

  // ---- автообновление встроенного браузера -------------------------------------------
  // Каденция спокойная: манифест стабильного канала проверяется при каждом старте
  // (но не чаще раза в неделю по состоянию) и раз в неделю долгой сессии;
  // скачивание — только если свежая версия отличается от установленной и
  // установленной больше 28 дней; первый запуск (встроенного нет) скачивает
  // сразу, параллельно работе системным браузером. Принятая версия вступает
  // в силу со следующего старта — работающую сессию (окно) не подменяем.
  // Исключение — первый запуск: когда версия готова, следующий поиск уже
  // идёт во встроенном браузере, а окно приложения переходит на него со
  // следующего запуска
  let browserDl = null;           // { version, received, total } — прогресс в /ping и плашке
  let browserBusy = false;        // одна проверка/скачивание одновременно
  let browserManual = !!opts.browser;   // браузер выбрали руками (--browser или в приложении)
  function browserDlView(){
    if (!browserDl) return null;
    return { version: browserDl.version, received: browserDl.received, total: browserDl.total,
             percent: browserDl.total ? Math.min(100, Math.round(browserDl.received / browserDl.total * 100)) : null };
  }
  async function browserAutoUpdate(){
    if (!env || opts.noBrowserUpdate || browserBusy) return;
    const st = env.status();
    if (!st.autoUpdate) return;                     // настройка в приложении: выкл
    const first = !st.current;                     // первый запуск — встроенного ещё нет
    if (!first && st.checkedAt && Date.now() - st.checkedAt < BROWSER_CHECK_MS) return;
    browserBusy = true;
    try {
      let v = "";
      try { v = await env.fetchStable(); }
      catch (e){
        log("встроенный браузер: проверка обновления не удалась (" + e.message + ") — попробую при следующем старте");
        return;
      }
      env.noteChecked();
      if (!v) return;
      if (first){
        await browserUpdateTo(v);
        return;
      }
      const cur = env.status();
      if (v === cur.current) return;               // свежего нет
      if (cur.currentAt && Date.now() - cur.currentAt < BROWSER_KEEP_MS){
        log("встроенный браузер: есть Chrome " + v + ", но установленному меньше 28 дней — не гонюсь за ним");
        return;
      }
      await browserUpdateTo(v);
    } finally { browserBusy = false; }
  }
  async function browserUpdateTo(v){
    log("встроенный браузер: скачиваю Chrome " + v + " — прогресс в окне приложения");
    try {
      browserDl = { version: v, received: 0, total: 0 };
      await env.download(v, (received, total) => { browserDl = { version: v, received: received, total: total }; });
      browserDl = null;
      if (!await env.accept(v)) return;
      // уже работающая сессия (окно) остаётся на прежней версии — вступит в
      // силу при следующем запуске; список в /ping дополняем, чтобы встроенный
      // можно было выбрать руками уже сейчас
      const emb2 = env.installed();
      if (!H.browsers.some((x) => x.path === emb2.exe)){
        H.browsers = [{ name: "Chrome (встроенный)", path: emb2.exe, version: v, embedded: true }].concat(H.browsers);
      }
      if ((!H.browser || !H.browser.embedded) && !browserManual){
        // первый запуск: встроенного не было (или системного не нашлось вовсе),
        // руками браузер не выбирали — следующий поиск уже идёт во встроенном
        H.browser = { name: "Chrome (встроенный)", path: emb2.exe, version: v, embedded: true };
        H.profileDir = appProfile;
        H.warm = null;                             // прогрев системного больше не нужен
        log("встроенный браузер готов — следующий поиск идёт уже в нём; окно приложения перейдёт на него со следующего запуска");
      } else {
        log("встроенный браузер: Chrome " + v + " готов — вступит в силу при следующем запуске");
      }
    } catch (e){
      browserDl = null;
      log("встроенный браузер: скачать не удалось (" + e.message + ") — работаю как есть", "warn");
    }
  }

  function hostOk(h){
    return h === "127.0.0.1:" + H.port || h === "localhost:" + H.port || h === "[::1]:" + H.port;
  }
  function sourceName(id){ return SOURCE_NAMES[id] || id; }

  // отчёты источников, до которых поиск не дошёл (отмена, браузер закрылся)
  function failRest(job){
    const why = job.cancelled ? "отменено" : (job.error ? "помощник: " + job.error : "источник не обработан");
    for (const s of job.sources){
      if (!job.results.some((r) => r.id === s.id)){
        job.seq++;
        job.results.push({ seq: job.seq, id: s.id, state: "err", error: why, ms: 0 });
        job.failed++;
      }
    }
  }
  function pushResult(job, id, r){
    job.seq++;
    r.seq = job.seq; r.id = id;
    job.results.push(r);
    if (r.state === "ok") job.done++; else job.failed++;
  }
  // пауза между источниками — с небольшой непостоянной добавкой, чтобы заходы
  // не шли строго по расписанию; отмена прерывает паузу
  async function pause(job){
    let ms = H.opts.pause + (H.opts.pause ? Math.floor(Math.random() * 600) : 0);
    while (ms > 0 && !job.cancelled){ await sleep(Math.min(200, ms)); ms -= 200; }
  }
  function summarize(job){
    return "отчётов " + job.done + ", ошибок " + job.failed + " из " + job.sources.length;
  }

  // фоновая вкладка обхода в живом браузере сессии (встроенный) или в браузере
  // поиска (системный): одна вкладка на поиск, закрывается после
  async function openTab(b){
    const targetId = (await b.cdp.send("Target.createTarget", { url: "about:blank" }, null, 15000)).targetId;
    const sessionId = (await b.cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true }, null, 15000)).sessionId;
    await b.cdp.send("Page.enable", {}, sessionId);
    await b.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: H.inject }, sessionId);
    return { targetId: targetId, sessionId: sessionId };
  }

  async function runJob(job){
    const t0 = Date.now();
    let b = null, targetId = null, restarts = 0;
    try {
      if (!H.browser) throw new Error("не найден браузер на Chromium (Chrome, Edge, Brave, Chromium)");
      if (H.warm){                       // идёт прогрев / открывается окно — дождёмся
        const w = H.warm;
        H.warm = null;
        await w;
      }
      if (H.browser.embedded){
        // один встроенный браузер на сессию: окно --app живёт, обход — фоновыми
        // вкладками; между поисками ничего не перезапускается
        b = job.browser = await ensureApp();
      } else {
        b = job.browser = await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                                profile: H.profileDir, headless: H.headless, log: log });
      }
      H.browser.version = b.version.replace(/^[^0-9]*/, "") || H.browser.version;
      if (job.cancelled) throw new Error("отменено");
      let tab = await openTab(b);
      targetId = job.targetId = tab.targetId;
      job.sessionId = tab.sessionId;
      log("поиск " + job.sid + ": обхожу " + job.sources.map((s) => sourceName(s.id)).join(" → "));
      for (let i = 0; i < job.sources.length; i++){
        const src = job.sources[i];
        if (job.cancelled) break;
        job.current = src.id;
        const r = await visitSource(b, tab.sessionId, src, job);
        // сессия умерла на источнике (закрыли окно): встроенный браузер
        // перезапускается без головы, источник проходится заново — не более
        // двух рестартов за поиск; системный — поиск честно падает, как раньше
        if (b.dead && H.browser.embedded && !job.cancelled && restarts < 2){
          restarts++;
          log("  " + sourceName(src.id) + ": встроенный браузер закрылся — перезапускаю без головы, дохожу источники", "warn");
          b = job.browser = await ensureApp();
          tab = await openTab(b);
          targetId = job.targetId = tab.targetId;
          job.sessionId = tab.sessionId;
          i--;       // источник, на котором закрылись, — заново
          continue;
        }
        log("  " + sourceName(src.id) + ": " + describeResult(r));
        // самопроверка: поисковики не должны видеть в помощнике автоматику
        if (i === 0 && typeof r.webdriver === "boolean")
          log(r.webdriver ? "браузер для сайтов выглядит как автоматизация (navigator.webdriver = true)" :
                            "браузер для сайтов выглядит как обычный (navigator.webdriver = false)", r.webdriver ? "warn" : "");
        if (r.state === "err") r.error = r.error.slice(0, 200);
        pushResult(job, src.id, r);
        // браузер закрыли снаружи (пользователь, система) — остальные источники не обойти
        if (b.dead) throw new Error("браузер закрылся во время поиска — нажмите «искать» ещё раз");
        if (i < job.sources.length - 1 && !job.cancelled) await pause(job);
      }
    } catch (e){
      job.error = String(e && e.message || e).slice(0, 300);
      log("поиск " + job.sid + ": остановлен — " + job.error, "warn");
    } finally {
      // сессию встроенного браузера (окно) не трогаем: закрываем только вкладку
      // обхода; системный браузер закрываем целиком, как раньше
      if (targetId && b && !b.cdp.closed && b.session){
        try { await b.cdp.send("Target.closeTarget", { targetId: targetId }, null, 2000); } catch (e){}
      }
      if (b && !b.session) await b.close();
      job.browser = null; job.sessionId = ""; job.targetId = ""; job.current = "";
      failRest(job);
      job.running = false; job.finished = Date.now();
      log("поиск " + job.sid + " завершён за " + ((Date.now() - t0) / 1000).toFixed(1) + " с: " + summarize(job));
    }
    return job;
  }

  function cancelJob(job, why){
    if (!job || job.cancelled) return;
    job.cancelled = true; job.why = why || "";
    // браузер закрываем сразу: страница текущего источника больше не нужна.
    // Сессию встроенного не трогаем — закрываем вкладку обхода, окно живёт
    const b = job.browser;
    if (b){
      if (b.session && job.targetId){
        try { b.cdp.send("Target.closeTarget", { targetId: job.targetId }, null, 2000).catch(() => {}); } catch (e){}
      } else killProc(b.proc);
    }
  }
  function startJob(body){
    sweep();
    const old = H.jobs.get(body.sid);
    if (old) return old;                        // тот же поиск прислали повторно — не перезапускаем
    const job = { sid: body.sid, q: body.q, sources: body.sources, seq: 0, results: [], done: 0, failed: 0,
                  running: true, finished: 0, current: "", cancelled: false, why: "", error: "",
                  created: Date.now(), browser: null, sessionId: "", targetId: "", done_promise: null };
    H.jobs.set(job.sid, job); H.order.push(job.sid);
    if (H.current && H.current.running) cancelJob(H.current, "заменён новым поиском");
    H.current = job;
    job.done_promise = H.chain.then(() => runJob(job));
    H.chain = job.done_promise.catch(() => {});
    while (H.order.length > JOBS_KEEP) H.jobs.delete(H.order.shift());
    return job;
  }
  // старые завершённые поиски никто уже не читает
  function sweep(){
    for (const sid of H.order.slice()){
      const j = H.jobs.get(sid);
      if (j && !j.running && j.finished && Date.now() - j.finished > JOB_TTL_MS){ H.jobs.delete(sid); H.order.splice(H.order.indexOf(sid), 1); }
    }
  }
  function jobView(job, after){
    sweep();
    if (!H.jobs.has(job.sid)) return null;
    return { sid: job.sid, running: job.running, total: job.sources.length, done: job.done, failed: job.failed,
             finished: !!job.finished, current: job.current,
             results: job.results.filter((r) => r.seq > (after || 0)) };
  }
  function ping(){
    return { fsHelper: true, v: B.version, port: H.port, app: uiAvailable(),
             browser: H.browser ? { ok: true, name: H.browser.name, version: H.browser.version || null } :
                       { ok: false, error: "не найден браузер на Chromium (Chrome, Edge, Brave, Chromium)" },
             // все найденные браузеры — приложение предлагает выбор, каким обходить
             browsers: H.browsers.map((b) => ({ name: b.name, path: b.path })),
             running: !!(H.current && H.current.running), update: H.update,
             // встроенный браузер: прогресс скачивания (пока качается) и настройка
             browserDownload: browserDlView(),
             browserAutoUpdate: env ? env.status().autoUpdate : null };
  }

  // ---- запросы -------------------------------------------------------------------
  function humanPage(){
    const p = ping();
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const rows = lines.slice(-12).map((l) => "<div class='" + (l.cls || "") + "'>" + esc(l.s) + "</div>").join("");
    return "<!doctype html><html lang='ru'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width, initial-scale=1'>" +
      "<meta http-equiv='refresh' content='5'><title>you.market — локальный помощник</title><style>" +
      "body{font:16px/1.5 system-ui,sans-serif;color:#222;background:#f3f3f3;margin:0;padding:24px;max-width:640px}" +
      "h1{font-size:20px;margin:0 0 8px}.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:16px 18px;margin-bottom:12px}" +
      ".warn{color:#a60}.muted{color:#777}code{background:#eee;padding:1px 5px;border-radius:4px}</style></head><body>" +
      "<h1>you.market — локальный помощник работает</h1>" +
      "<div class='card'>Версия <b>" + esc(p.v || "разработка") + "</b> · адрес <code>http://127.0.0.1:" + H.port + "</code><br>" +
      "Браузер: " + (p.browser.ok ? esc(p.browser.name) + (p.browser.version ? " " + esc(p.browser.version) : "") : "<span class='warn'>" + esc(p.browser.error) + "</span>") + "<br>" +
      "Сейчас: " + (p.running ? "идёт поиск (" + esc(H.current ? H.current.current : "") + ")" : "ожидаю запрос со страницы") + "<br>" +
      (p.update ? "<span class='warn'>Вышла версия помощника " + esc(p.update.version) + " — <a href='" + RELEASES_URL + "'>скачать</a></span><br>" : "") +
      "<span class='muted'>Приложение — это страница <a href='http://127.0.0.1:" + H.port + "/'>http://127.0.0.1:" + H.port + "/</a>: " +
      "поиск и карточки работают целиком на устройстве. Сайт you.market — запасной путь. " +
      "Остановка — кнопка «закрыть» в окне приложения или закрыть окно консоли (Ctrl+C).</span></div>" +
      "<div class='card muted' style='font-size:13px;line-height:1.45'>Журнал для отладки — файл <code>" + esc(fileLog.file() || "недоступен") + "</code> (живёт между запусками); " +
      "в окне приложения — кнопка «журнал»: скопировать или скачать." + (rows ? "<div style='margin-top:6px'>" + rows + "</div>" : "") + "</div>" +
      "</body></html>";
  }

  async function checkUpdate(){
    if (opts.noUpdate || !B.version) return;
    try {
      const r = await fetch(latestUrl, { signal: AbortSignal.timeout(UPDATE_MS), redirect: "follow" });
      if (!r.ok) return;
      const j = await r.json();
      const v = j && j.helper && j.helper.version ? String(j.helper.version) : "";
      if (v && cmpVersion(v, B.version) > 0){
        H.update = { version: v, url: RELEASES_URL };
        log("вышла версия помощника " + v + " (у вас " + B.version + ") — скачать: " + RELEASES_URL, "warn");
      }
    } catch (e){ /* сети нет — проверим в следующий раз */ }
  }

  const server = H.server = http.createServer((req, res) => {
    const origin = req.headers.origin || "";
    // тот же origin — страница приложения, которую помощник раздаёт сам (порт
    // известен после listen); её POST /search и /shutdown идут без предзапроса
    const sameOrigin = ["http://127.0.0.1:" + H.port, "http://localhost:" + H.port, "http://[::1]:" + H.port];
    const cors = origins.includes(origin) || sameOrigin.includes(origin);
    let u;
    try { u = new URL(req.url, "http://" + (req.headers.host || "127.0.0.1")); } catch (e){ u = new URL("http://127.0.0.1/"); }
    const reply = function(code, obj){
      const text = typeof obj === "string" ? obj : JSON.stringify(obj);
      const h = { "Content-Type": typeof obj === "string" ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
                  "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" };
      if (cors){ h["Access-Control-Allow-Origin"] = origin; h["Vary"] = "Origin"; }
      res.writeHead(code, h);
      res.end(text);
    };
    // файл страницы приложения (index.html, app.js, …) — только из списка UI_FILES
    const sendUiFile = function(name){
      const text = uiFile(name);
      if (text === null) return reply(404, { error: "нет такого адреса" });
      const type = /\.html$/.test(name) ? "text/html; charset=utf-8" :
                   /\.js$/.test(name) ? "text/javascript; charset=utf-8" :
                   "application/json; charset=utf-8";
      res.writeHead(200, { "Content-Type": type, "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
      res.end(text);
    };
    // имя хоста — только петля: защита от подмены DNS (страница в чужом домене
    // не сможет обратиться к помощнику, даже если он отвечает на 127.0.0.1)
    if (!hostOk(req.headers.host || "")) return reply(403, { error: "Host должен быть 127.0.0.1 или localhost" });
    if (req.method === "OPTIONS"){
      if (!cors) return reply(403, { error: "origin не разрешён" });
      res.writeHead(204, { "Access-Control-Allow-Origin": origin, "Vary": "Origin", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                           "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "600" });
      return res.end();
    }
    if (req.method === "GET"){
      if (origin && !cors) return reply(403, { error: "origin не разрешён" });
      if (u.pathname === "/ping"){
        // сердце страницы приложения: пока дышит — окно открыто
        if (u.searchParams.get("ui") === "1"){ H.ui.seen = true; H.ui.last = Date.now(); }
        return reply(200, ping());
      }
      // журнал для отладки: последние строки — из файла (живёт между запусками),
      // файл недоступен — из кольца в памяти. В приложении — кнопка «журнал»
      if (u.pathname === "/log"){
        let want = parseInt(u.searchParams.get("lines") || "150", 10);
        if (!(want > 0)) want = 150;
        want = Math.min(want, 500);
        const fromFile = fileLog.tail(want);
        const out = (fromFile && fromFile.length ? fromFile : lines.map((l) => l.s)).slice(-want);
        return reply(200, { v: B.version, lines: out, file: fileLog.file() });
      }
      // «/» — страница приложения (тот же интерфейс, что на сайте, — целиком
      // на устройстве); страница состояния переехала на «/status»
      if (u.pathname === "/") return uiAvailable() ? sendUiFile("index.html") : reply(200, humanPage());
      if (u.pathname === "/status") return reply(200, humanPage());
      if (UI_FILES.includes(u.pathname.slice(1))) return sendUiFile(u.pathname.slice(1));
      const m = /^\/job\/([A-Za-z0-9_-]{1,64})$/.exec(u.pathname);
      if (m){
        const job = H.jobs.get(m[1]);
        const view = job ? jobView(job, parseInt(u.searchParams.get("after") || "0", 10) || 0) : null;
        if (!view) return reply(404, { error: "поиск не найден — помощник, возможно, перезапускался" });
        return reply(200, view);
      }
      return reply(404, { error: "нет такого адреса" });
    }
    if (req.method === "POST"){
      if (!cors) return reply(403, { error: "origin не разрешён" });
      // только JSON: «простой» запрос из чужой вкладки без предзапроса не пройдёт
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return reply(415, { error: "нужен Content-Type: application/json" });
      let body = "";
      let over = false;
      req.on("data", (d) => {
        body += d;
        // слишком большое тело: отвечаем и остальное просто вычитываем, чтобы
        // клиент получил ответ, а не обрыв соединения
        if (body.length > MAX_BODY && !over){ over = true; reply(413, { error: "тело запроса больше 64 КБ" }); req.resume(); }
      });
      req.on("error", () => {});
      req.on("end", () => {
        if (over) return;
        let j;
        try { j = JSON.parse(body); } catch (e){ return reply(400, { error: "тело — не JSON" }); }
        if (u.pathname === "/search"){
          const v = validateSearch(j);
          if (v.error) return reply(400, v);
          const job = startJob(v);
          return reply(202, { sid: job.sid, accepted: true, total: job.sources.length });
        }
        if (u.pathname === "/cancel"){
          const job = H.jobs.get(String((j && j.sid) || ""));
          if (job) cancelJob(job, "отменён страницей");
          return reply(200, { cancelled: !!job });
        }
        if (u.pathname === "/shutdown"){
          // кнопка «закрыть» в окне приложения: останавливаемся после ответа
          H.ui.stopRequested = true;
          return reply(200, { stopping: true });
        }
        if (u.pathname === "/log"){
          // ошибка на странице приложения: попадает в общий журнал — так в нём
          // видны обе стороны (и помощник, и страница)
          const msg = String((j && j.msg) || "").replace(/\s+/g, " ").trim().slice(0, 500);
          if (!msg) return reply(400, { error: "пустое сообщение" });
          log("страница: " + msg, "warn");
          return reply(200, { ok: true });
        }
        if (u.pathname === "/browser"){
          // выбор браузера в приложении: каким установленным браузером обходить.
          // Имя или путь обязаны быть из найденных — чужой путь не откроем
          const want = String((j && (j.path || j.name)) || "");
          const b = H.browsers.find((x) => x.path === want || x.name === want);
          if (!b) return reply(400, { error: "нет такого браузера (список — в /ping)" });
          browserManual = true;      // ручной выбор: автообновление не переключает обход само
          if (b.embedded){
            // встроенный: сессия (окно --app, если открыто) не трогается —
            // обход пойдёт вкладками того же браузера
            H.browser = { name: b.name, path: b.path, version: b.version, embedded: true };
            H.profileDir = appProfile;
            if (appB && !appWindow) closeApp();          // headless-сессия прежнего выбора больше не нужна
            H.log("браузер для поиска: встроенный Chrome" + (b.version ? " " + b.version : ""));
            return reply(200, { browser: { ok: true, name: b.name, version: b.version || null } });
          }
          H.browser = { name: b.name, path: b.path, version: browserVersion(b.path) };
          H.profileDir = profileDirOf(opts, b);   // профиль у каждого браузера свой
          if (appB && !appWindow) closeApp();     // headless-сессия встроенного больше не нужна
          H.warm = warmupBrowser(H);              // пустой профиль нового браузера — заранее и без окна
          H.log("браузер для поиска: " + b.name + " (" + b.path + ")");
          return reply(200, { browser: { ok: true, name: b.name, version: H.browser.version || null } });
        }
        if (u.pathname === "/browser-update"){
          // настройка в приложении: обновлять ли встроенный браузер автоматически
          if (!env) return reply(400, { error: "встроенный браузер здесь не поддерживается" });
          if (!j || typeof j.auto !== "boolean") return reply(400, { error: "нужно { auto: true|false }" });
          const on = env.setAutoUpdate(j.auto);
          H.log("настройка: автообновление встроенного браузера — " + (on ? "включено" : "выключено"));
          return reply(200, { browserAutoUpdate: on });
        }
        return reply(404, { error: "нет такого адреса" });
      });
      return;
    }
    reply(405, { error: "метод не поддерживается" });
  });

  let updater = null;
  let browserTimer = null;
  async function start(){
    H.inject = injectSource();
    if (!opts.noBrowser && !H.browser) log("браузер на Chromium не найден — поиск через помощник невозможен (установи Chrome, Edge, Brave или Chromium)", "warn");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port, opts.host, () => { server.removeListener("error", reject); resolve(); });
    });
    H.port = server.address().port;
    H.listening = true;
    H.startedAt = Date.now();
    // проверка обновления — сразу и дальше раз в несколько часов; адрес манифеста
    // можно подменить (opts.latestUrl) — только для тестов
    if (!opts.noUpdate && B.version){ updater = setInterval(() => { checkUpdate(); }, UPDATE_EVERY_MS); if (updater) updater.unref(); }
    H.updateChecked = checkUpdate();
    // автообновление встроенного браузера — при старте (недельная каденция по
    // состоянию) и дальше раз в неделю долгой сессии. Только в сборке: в
    // репозитории (version.json даёт номер версии, но сборка не вшита)
    // выключено, как и проверка обновления; тесты включают ручкой
    // opts.browserAutoUpdate и подменяют манифест локальным сервером
    if (env && !opts.noBrowserUpdate && (BUILD || opts.browserAutoUpdate)){
      browserTimer = setInterval(() => { browserAutoUpdate(); }, BROWSER_CHECK_MS);
      if (browserTimer) browserTimer.unref();
      H.browserUpdated = browserAutoUpdate();
    }
  }
  async function stop(){
    if (H.current && H.current.running) cancelJob(H.current, "помощник останавливается");
    if (updater){ clearInterval(updater); updater = null; }
    if (browserTimer){ clearInterval(browserTimer); browserTimer = null; }
    await H.chain.catch(() => {});
    await closeApp();     // встроенный браузер — наш: окно и сессию закрываем сами
    await new Promise((resolve) => { if (H.listening) server.close(() => resolve()); else resolve(); });
    H.listening = false;
  }
  return H;
}

async function main(){
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e){ console.error("✗ " + e.message); process.exit(2); }
  if (opts.version){ console.log(BUILD_INFO.version || "разработка (номер версии не задан)"); return; }
  if (opts.help){ console.log(HELP); return; }
  const H = createHelper(opts);
  try { await H.start(); }
  catch (e){
    console.error("✗ не удалось слушать " + opts.host + ":" + opts.port + " — " + e.message +
                  (e.code === "EADDRINUSE" ? " (помощник уже запущен?)" : ""));
    process.exit(1);
  }
  H.log("помощник you.market " + (BUILD_INFO.version || "dev") + " слушает http://" + opts.host + ":" + H.port +
        (uiAvailable() ? " — страница приложения работает по этому адресу, поиск идёт с этого устройства" :
                        " — оставь это окно открытым (можно свернуть) и нажми «искать» на странице"));
  if (H.browser) H.log("браузер: " + H.browser.name + (H.browser.version ? " " + H.browser.version : "") +
                       (H.browser.embedded ? " — встроенный: окно --app и обход вкладками одного браузера" :
                        (uiAvailable() ? " — поиск и окно приложения" : "")) +
                       " · профиль: " + H.profileDir);
  // прогрев первого запуска: создаём профиль обхода до первого «искать»,
  // чтобы поиск срабатывал и в первый раз — только системному браузеру;
  // встроенный живёт сессией (окно при старте или первый поиск) и в прогреве
  // не нуждается: между поисками ничего не перезапускается
  if (!opts.noBrowser && H.browser && !H.browser.embedded) H.warm = warmupBrowser(H);
  // окно приложения: с этого момента жизненный цикл помощника — у окна.
  // Встроенный браузер сам и есть окно (--app, живёт сессию и дышит сердцем);
  // системный — открываем чужой браузер, как раньше
  let opened = false;
  if (!opts.noWindow && !opts.noBrowser && uiAvailable()){
    if (H.browser && H.browser.embedded && !H.headless){
      H.warm = H.startAppWindow();   // поиск подождёт, пока окно поднимется
    } else {
      opened = openAppWindow("http://127.0.0.1:" + H.port + "/", H.log);
      if (opened) H.ui.opened = true;
      else H.log("не удалось открыть окно приложения сам — открой http://127.0.0.1:" + H.port + "/ в браузере", "warn");
    }
  }
  let byeDone = false;
  const bye = () => {
    if (byeDone) return;
    byeDone = true;
    H.stop().then(() => process.exit(0));
  };
  // жизненный цикл — у окна приложения: «закрыть» в окне останавливает помощника;
  // окно, которое мы открыли сами, останавливает его и своим закрытием (сердце
  // остановилось). Консольный запуск (без окна) живёт до Ctrl+C
  const watch = setInterval(() => {
    if (H.ui.stopRequested ||
        (H.ui.opened && H.ui.seen && Date.now() - H.ui.last > UI_LOST_MS && !(H.current && H.current.running))){
      H.log("окно приложения закрылось — останавливаю помощника");
      bye();
    }
  }, 1000);
  watch.unref();
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
  process.on("SIGHUP", bye);
}

if (require.main === module) main();

module.exports = { createHelper: createHelper, parseArgs: parseArgs, parseOrigin: parseOrigin, findBrowser: findBrowser,
                   browserCandidates: browserCandidates, warmupBrowser: warmupBrowser,
                   browserArgs: browserArgs, browserVersion: browserVersion, dirVersion: dirVersion, dataDir: dataDir, whichSync: whichSync,
                   resolveHeadless: resolveHeadless, validateSearch: validateSearch, cmpVersion: cmpVersion,
                   launchBrowser: launchBrowser, visitSource: visitSource, evaluate: evaluate, score: score,
                   injectSource: injectSource, Cdp: Cdp, BUILD_INFO: BUILD_INFO, SOURCE_IDS: SOURCE_IDS,
                   SOURCE_NAMES: SOURCE_NAMES, SITE_ORIGIN: SITE_ORIGIN, LATEST_URL: LATEST_URL, RELEASES_URL: RELEASES_URL,
                   LIB_FILES: LIB_FILES, UI_FILES: UI_FILES, uiAvailable: uiAvailable, uiFile: uiFile,
                   defaultBrowser: defaultBrowser, openAppWindow: openAppWindow, HELP: HELP,
                   createBrowserEnv: createBrowserEnv, probeBrowser: probeBrowser, unzipSync: unzipSync,
                   zipCrc32: zipCrc32, cftPlatform: cftPlatform, cftArchiveUrl: cftArchiveUrl,
                   cftStableVersion: cftStableVersion, downloadFile: downloadFile,
                   CFT_MANIFEST_URL: CFT_MANIFEST_URL, CFT_DOWNLOAD_BASE: CFT_DOWNLOAD_BASE, BROWSER_DIR: BROWSER_DIR };
