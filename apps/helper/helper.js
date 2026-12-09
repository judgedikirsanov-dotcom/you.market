#!/usr/bin/env node
// ============================================================================
// helper.js — приложение you.market (локальный помощник, этап 4 дорожной карты).
//
// При запуске помощник сам раздаёт страницу приложения — тот же интерфейс, что
// на сайте (apps/web), — с 127.0.0.1, и открывает её окном приложения в
// собственном Chrome (обычное окно с одной вкладкой-страницей; в консоли — не
// открывает с --no-window). Пользователь сразу ищет и работает с карточками
// внутри приложения; сайт you.market остаётся запасным путём (там — релей,
// «Шаттл»). Пока окно открыто, страница «дышит» в /ping?ui=1 — закрыл окно,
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
//   • окружение своего Chrome: помощник скачивает официальный дистрибутив
//     Google Chrome (MSI/deb) с dl.google.com и распаковывает его в свою
//     папку данных — без установки в систему и прав администратора;
//     установка и обновление — вручную, кнопками в настройках приложения
//     (никакого автообновления), версия назначается текущей только после
//     приёмочного запуска;
//   • установленный свой Chrome — основной браузер: один экземпляр
//     живёт всю сессию (окно приложения при старте), обход источников идёт
//     фоновыми вкладками того же окна, между поисками ничего не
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
const { Readable } = require("stream");
const { spawn, spawnSync } = require("child_process");
const zlib = require("zlib");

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
const UI_FILES = ["index.html", "install.html", "app.js", "bridge-lib.js", "filter-core.js", "core.js",
                  "planner.js", "registry.js", "shuttle.js", "channels.js", "version.json"];

// сайт-агрегатор: только его origin (плюс --origin) может обращаться к помощнику
const SITE_ORIGIN = "https://judgedikirsanov-dotcom.github.io";
const LATEST_URL = "https://github.com/judgedikirsanov-dotcom/you.market/releases/latest/download/latest.json";
const RELEASES_URL = "https://github.com/judgedikirsanov-dotcom/you.market/releases/latest";

// источники, которые помощнику разрешено обходить (id — как на странице)
const SOURCE_IDS = ["google", "yandex", "bing", "ddg", "brave", "mojeek", "marginalia",
                    "ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo",
                    "megamarket", "ebay", "amazon"];
const SOURCE_NAMES = { google: "Google", yandex: "Яндекс", bing: "Bing", ddg: "DuckDuckGo", brave: "Brave",
                       mojeek: "Mojeek", marginalia: "Marginalia", ozon: "Ozon", avito: "Avito", ali: "AliExpress",
                       wb: "Wildberries", yamarket: "Яндекс Маркет", citilink: "Ситилинк", dns: "DNS",
                       mvideo: "М.Видео", megamarket: "Мегамаркет", ebay: "eBay", amazon: "Amazon" };

const DEFAULT_PORT = 8765;
const SID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_BODY = 64 * 1024;
// витрины: карточки подгружаются по мере прокрутки — помощник листает ленту
const FEED_IDS = ["ozon", "avito", "ali", "wb", "yamarket", "citilink", "dns", "mvideo",
                  "megamarket", "ebay", "amazon"];
// источники и витрины: поисковики — по 2 страницы, магазины — 3 напрямую, всего
// до MAX_SOURCES адресов в одном поиске
const MAX_SOURCES = 28;
const JOBS_KEEP = 4;                 // сколько последних поисков помнит помощник
const JOB_TTL_MS = 10 * 60 * 1000;   // и как долго страницу ещё ждут отчёты
const START_MS = 20000;              // браузер должен открыть порт отладки
const NAV_MS = 20000;                // предельное время на один источник
const SRC_PARALLEL = 3;              // сколько источников обходим одновременно — вкладки, как у человека
const VERIFY_PAGE_MS = 12000;        // …и на одну страницу товара
const VERIFY_TABS = 3;               // сколько страниц товара проверяем одновременно
const VERIFY_PER_SOURCE = 10;        // сколько ссылок одного источника открываем за ценами (живой тест 3.16: ноль карточек при живых ценах на страницах — проверяем щедрее)
const VERIFY_BUDGET_MS = 60000;      // и не дольше этого на один источник
const VERIFY_HUMAN_MS = 45000;       // антибот на странице товара: столько ждём человека (один раз за поиск)
const VERIFY_MS = 120000;            // сколько ждать, пока пользователь пройдёт капчу
const AFTER_LOAD_MS = 5000;          // после загрузки ждём появления результатов
const AFTER_FEED_MS = 9000;          // …у площадок — дольше: каталог дорисовывается на клиенте
const STILL_MS = 1200;               // …но не дольше, чем страница стоит на месте без результатов
const STILL_FEED_MS = 3500;          // …у площадок — щедрее: выдача дорисовывается рывками
const SETTLE_MS = 600;               // результатов достаточно — даём договориться странице
const POLL_MS = 350;
const GOOD_ITEMS = 3;                // «достаточно» результатов у источника
const SCROLLS = 3;                   // шагов прокрутки у витрин и скудной выдачи
const SCROLL_STEP_MS = 900;          // пауза между шагами — страница подгружает карточки
const RETRY_MS = 1500;               // пауза перед повтором пустой выдачи
const PAGE2_MIN_ITEMS = 8;           // вторая страница выдачи — если на первой столько же или больше
const CLOSE_MS = 5000;
const UPDATE_MS = 4000;
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;
const UI_LOST_MS = 15000;             // столько молчит сердце закрытого окна приложения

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
              noUpdate: false, noWindow: false, noRegistry: false, version: false, help: false };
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
      case "--no-registry": o.noRegistry = true; break;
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
  "локальный помощник you.market — приложение: страница поиска работает от него, обход источников — только в собственном Chrome помощника (ставится кнопкой в окно приложения)",
  "  node helper.js                        слушать http://127.0.0.1:" + DEFAULT_PORT + " и открыть окно приложения",
  "  --port N                              другой порт (по умолчанию " + DEFAULT_PORT + ")",
  "  --origin АДРЕС                        дополнительный origin страницы, которому разрешён доступ",
  "                                        (например http://127.0.0.1:8000 — для локальной страницы)",
  "  --browser ПУТЬ                        свой Chromium для обхода вместо собственного Chrome (отладка и тесты; на пользовательские браузеры помощник не садится)",
  "  --browser-arg ФЛАГ                    дополнительный флаг запуска браузера (для диагностики и тестов)",
  "  --data-dir ПАПКА                       папка данных (профиль браузера живёт в ПАПКА/profile)",
  "  --pause МС                            пауза между источниками (по умолчанию 1500)",
  "  --headless | --headed                 без окна браузера / с окном (на Linux без экрана — без окна)",
  "  --no-window                           не открывать окно приложения (только сервер)",
  "  --no-browser                          только HTTP, браузер не запускать (тесты)",
  "  --no-update                           не проверять обновление при старте (и не ставить свой Chrome при первом запуске)",
  "  --no-registry                         не обновлять реестр магазинов при запуске (сам реестр работает)",
  "  --quiet                               не писать журнал в консоль",
  "  --version | --help",
  "Переменные окружения: FS_BROWSER (как --browser), FS_BROWSER_ARGS (флаги через «|»)."
].join("\n");

// ---- где что лежит --------------------------------------------------------------
// папка данных помощника. Сборка (один исполняемый файл) — переносимая установка:
// данные лежат рядом с самой программой, в папке, куда распаковали архив, —
// вместе с ними и свой Chrome (browser/<версия>), как договаривались: увидели
// папку приложения — увидели всё. Не пишется (только для чтения) — откатываемся
// в профиль пользователя. Запуск из репозитория (node helper.js) — профиль
// пользователя: рабочее дерево не засоряем
let IS_SEA = false;
try { IS_SEA = !!require("node:sea").isSea(); } catch (e){}
function dataDir(env){
  env = env || process.env;
  if (IS_SEA){
    const beside = path.join(path.dirname(process.execPath), "you-market-helper-data");
    try { fs.mkdirSync(beside, { recursive: true }); return beside; } catch (e){}
  }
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

// какие браузеры помощник вообще согласен обходить: только явно указанный
// (--browser / FS_BROWSER — отладка и тесты) и свой Chrome (добавляется в
// списке отдельно). Системные браузеры пользователя не ищем и не трогаем
// вовсе: обход идёт исключительно в собственном Chrome помощника — один
// доверенный бинарник знакомой сборки, никаких сюрпризов чужих установок
function browserCandidates(opts){
  opts = opts || {};
  const cands = [];
  const want = opts.browser || process.env.FS_BROWSER;
  if (want) cands.push({ name: "браузер из " + (opts.browser ? "--browser" : "FS_BROWSER"), path: want });
  const found = [];
  for (const c of cands){
    try {
      if (!fs.statSync(c.path).isFile()) continue;
      if (!found.some((x) => x.path === c.path)) found.push(c);
    } catch (e){}
  }
  return found;
}

// браузер, которым помощник обходит источники: первый из кандидатов —
// в приложении это свой Chrome (единственный кандидат), иначе отладочный
function findBrowser(opts){
  const found = browserCandidates(opts);
  return found.length ? found[0] : null;
}

// браузер по умолчанию в системе, если его удалось найти. Windows — ProgId
// из реестра (UserChoice http/https), macOS — LSHandlers LaunchServices,
// Linux — xdg-settings; имя маппится на известные пути. Нужен только для
// одного: открыть окно с предложением установить собственный Chrome (и
// запасной путь «открой адрес сам»). Обход в браузере пользователя не идёт
// никогда — ни в Firefox (ff: true), ни в его Chromium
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

// открыть страницу приложения в браузере по умолчанию — окно с предложением
// установить собственный Chrome (сам помощник обходит источники только в нём).
// Это просто страница: браузер пользователя используется только чтобы её
// показать; после установки окно приложения переезжает в собственный Chrome
// помощника (обычное окно, принимающее вкладки обхода), а эта вкладка не нужна
function openAppWindow(url, log){
  const say = log || function(){};
  const def = defaultBrowser();
  try {
    if (def){
      say("открываю окно приложения в " + def.name + " (браузер по умолчанию)" +
          (def.ff ? " — только чтобы показать страницу: обход в нём не идёт" : ""));
      const p = spawn(def.path, ["--new-window", url],
                     { detached: true, stdio: "ignore", windowsHide: false });
      p.on("error", () => {});   // не запустился — ниже откроем адресом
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
  // окно приложения — обычное окно Chrome с одной вкладкой-страницей.
  // Прежнее --app-окно не принимало вкладки обхода (нет панели вкладок), и
  // Chrome заводил под каждую отдельное окно — «второй хром», который не
  // побороть свёртыванием (живой тест 3.16). Обычное окно принимает вкладки
  // обхода фоном в свою же панель вкладок — второго окна нет вовсе
  if (o.app) a.push(o.app);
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
// app — адрес окна приложения (вместо пустой вкладки about:blank)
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

// ---- окружение браузера приложения (свой Google Chrome) ----------------------------
// Помощник владеет браузером целиком: скачивает официальный дистрибутив
// Google Chrome (Windows — MSI, Linux — deb) с dl.google.com и распаковывает
// его в папку приложения — без установки в систему: без прав администратора,
// без реестра, ярлыков и аптов; системные браузеры пользователя не трогаем.
// Обычный Chrome, без пометки «для тестирования». Чтобы вскрыть MSI-луковицу
// (MSI → cab → setup.exe → updater.7z → chrome_installer.exe → chrome.7z),
// рядом с помощником едет сам распаковщик — официальные 7z.exe и 7z.dll
// ложатся в архив приложения при сборке: ставить на машину пользователя
// не нужно ничего. Версии живут в ПАПКА_ДАННЫХ/browser/<версия>/, решение —
// в installed.json: текущая и предыдущая (пока новая не доказала запуск,
// старая жива). Установка — атомарная: распаковка в служебную папку,
// приёмочный запуск, один rename. Обновление и удаление — только вручную,
// кнопками в настройках приложения: автоматического режима нет. Никакого
// перераспространения: скачиваем сами, по HTTPS, только с dl.google.com —
// дистрибутив и больше ничего
const CHROME_WIN_URL = "https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise64.msi";
const CHROME_LINUX_URL = "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb";
// канал Chrome for Testing: официальный прямой zip (googlechromelabs →
// storage.googleapis.com) — плоская упаковка, без msiexec и вложенных архивов.
// Запасной путь установки на Windows, когда официальный MSI не получился:
// обычный Chrome — основной канал (договорённость с 3.9), а MSI с 2025 года
// не отдаёт файлы через msiexec /a — добывается цепочкой вложенных архивов
// своим 7z. Linux — по-прежнему deb
const CFT_JSON_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
const BROWSER_DIR = "browser";                    // подпапка своего Chrome в папке данных
const DL_MAX_BYTES = 400 * 1024 * 1024;            // дистрибутив Chrome меньше 400 МБ
const DL_MIN_BYTES = 40 * 1024 * 1024;             // …и больше 40 МБ; меньше — это не Chrome
const EXTRACT_MS = 10 * 60 * 1000;                 // распаковка дистрибутива — до десяти минут

// платформа дистрибутива Chrome для этой системы; null — своего Chrome нет
// (darwin, win32-x86, linux-arm…) — помощник остаётся на системных браузерах
function chromePlatform(os, arch){
  os = os || process.platform; arch = arch || process.arch;
  if (os === "win32") return arch === "ia32" ? null : "win64";
  if (os === "linux") return arch === "x64" ? "linux64" : null;
  return null;
}

// адрес официального дистрибутива Chrome для платформы (base — только для
// тестов: локальный сервер с собственным пакетом)
function chromePackageUrl(platform, base){
  if (platform === "win64") return base ? base + "/chrome.msi" : CHROME_WIN_URL;
  if (platform === "linux64") return base ? base + "/chrome.deb" : CHROME_LINUX_URL;
  throw new Error("для этой системы своего Chrome нет");
}

// адрес описания канала Chrome for Testing (base — только для тестов:
// локальный сервер с собственным описанием)
function cftJsonUrl(base){
  return base ? base + "/cft.json" : CFT_JSON_URL;
}

// из описания канала — ссылка и версия Chrome для платформы (win64 и т.п.);
// null — в описании платформы нет
function cftPick(j, platform){
  try {
    const ch = j && j.channels && j.channels.Stable;
    const one = ((ch && ch.downloads && ch.downloads.chrome) || []).find(
      (x) => x && x.platform === platform && /^https?:\/\//.test(x.url || ""));
    return one ? { version: String(ch.version || ""), url: one.url } : null;
  } catch (e){ return null; }
}

// свой распаковщик 7z: официальные 7z.exe и 7z.dll едут в архиве приложения
// рядом с самой программой — для распаковки дистрибутива Chrome пользователю
// не нужно ставить на машину ничего. Рядом нет (архив распаковали не целиком) —
// пробуем PATH (в репозитории и на CI 7z есть системный); нет нигде — честная
// ошибка: переустановить ничего не нужно, достаточно распаковать архив целиком
function sevenZipExe(){
  if (IS_SEA){
    const p = path.join(path.dirname(process.execPath), "7z.exe");
    try { if (fs.statSync(p).isFile()) return p; } catch (e){}
  }
  return whichSync("7z");
}

// ---- deb без зависимостей: ar-контейнер читаем сами -------------------------------
// Официальный deb — это ar-архив; внутри data.tar.xz с файлами Chrome.
// tar распаковываем системным (он есть на любом десктопе с deb-пакетами) —
// установка в систему не происходит, файлы ложатся только в нашу папку
function debDataTar(buf){
  if (buf.slice(0, 8).toString() !== "!<arch>\n") throw new Error("deb повреждён — это не ar-архив");
  const names = [];
  let p = 8;
  while (p + 60 <= buf.length){
    const name = buf.slice(p, p + 16).toString().replace(/[\/ ]+$/, "");
    const size = parseInt(buf.slice(p + 48, p + 58).toString().trim(), 10);
    if (!Number.isFinite(size) || size < 0 || p + 60 + size > buf.length)
      throw new Error("deb повреждён — оглавление ar не сходится");
    if (/^data\.tar(\.[a-z0-9]+)?$/.test(name)) names.push({ name: name, at: p + 60, size: size });
    p += 60 + size + (size % 2);
  }
  const pick = (re) => names.find((n) => re.test(n.name));
  return pick(/\.xz$/) || pick(/\.gz$/) || pick(/\.bz2$/) || pick(/^data\.tar$/);
}

// ---- распаковка дистрибутива в свою папку ----------------------------------------
// Windows: MSI распаковывается «административной установкой» msiexec /a —
// штатный режим Windows Installer, достаёт файлы без установки в систему и
// без прав администратора. Linux: deb → data.tar.xz → системный tar.
// Оба возвращают путь к chrome(.exe) внутри распакованной папки
function extractPackage(pkgPath, tmpDir, osName, log){
  fs.mkdirSync(tmpDir, { recursive: true });
  if (osName === "win32"){
    const treeList = function(){
      try {
        const names = [];
        (function walk(d, depth){
          if (depth > 4 || names.length > 14) return;
          for (const n of fs.readdirSync(d)){
            const p = path.join(d, n);
            names.push(n + (fs.statSync(p).isDirectory() ? "/" : ""));
            if (fs.statSync(p).isDirectory()) walk(p, depth + 1);
          }
        })(tmpDir, 0);
        return names.join(", ") || "(пусто)";
      } catch (e){ return "(не прочиталось: " + e.message + ")"; }
    };
    // MSI Google Chrome (с 2025 года, WiX+updater) не отдаёт файлы через
    // msiexec /a — административная установка просто копирует сам MSI
    // (админ-образ) без файлов Chrome, проверено на MSI 158.0.8127.108.
    // Всё, что внутри, — цепочка архивов: setup.exe (7z-SFX) → updater.7z →
    // chrome_installer.exe (SFX) → chrome.7z → Chrome-bin/<версия>/chrome.exe.
    // Поэтому после штатной попытки msiexec /a идёт 7z: вскрывает MSI и все
    // вложенные архивы сам (подробности в цикле ниже). В ошибку попадают хвост
    // журнала msiexec (/l*v) и список распакованного — причина видна сразу
    const msiLog = path.join(path.dirname(tmpDir), ".msiexec.log");
    log("браузер приложения: распаковываю MSI (msiexec /a, без установки в систему)…");
    const r = spawnSync("msiexec", ["/a", pkgPath, "/qn", "/l*v", msiLog, "TARGETDIR=" + tmpDir + path.sep],
                        { encoding: "utf8", timeout: EXTRACT_MS });
    const msiTail = function(){
      try { return String(fs.readFileSync(msiLog, "utf8")).split(/\r?\n/).filter(Boolean).slice(-3).join(" | "); }
      catch (e){ return ""; }
    };
    let exe = findChromeExe(tmpDir);
    let said = "";
    if (r.error || r.status !== 0) said = "msiexec не распаковал MSI — код " + (r.error ? r.error.message : r.status);
    else if (!exe) said = "msiexec отработал (код 0), но chrome.exe не дал — в распаковке: " + treeList();
    if (said){
      const tail = msiTail();
      if (tail) said += "; журнал msiexec: " + tail;
      log("браузер приложения: " + said + " — пробую свой 7z", "warn");
      const sz = sevenZipExe();
      if (!sz)
        throw new Error(said + "; распаковщика нет: 7z.exe и 7z.dll должны лежать рядом с программой — " +
                        "распакуйте архив приложения целиком и попробуйте ещё раз (в PATH 7z тоже не найден)");
      const z = spawnSync(sz, ["x", "-y", "-o" + tmpDir, pkgPath], { encoding: "utf8", timeout: EXTRACT_MS });
      exe = findChromeExe(tmpDir);
      // «Луковичный» цикл: каждый найденный архив (.cab/.7z/.zip, большие
      // потоки без расширения, большие SFX-EXE) 7z вскрывает в свою короткую
      // папку x0_0, x1_0… (глубина пути на windows ограничена 260 символами),
      // и так до появления chrome.exe — до пяти кругов
      const tried = [];
      for (let round = 0; !exe && round < 5; round++){
        const fresh = archiveCandidates(tmpDir).filter((p) => tried.indexOf(p) < 0);
        if (!fresh.length) break;
        log("браузер приложения: вскрываю вложенные архивы (" + fresh.length +
            " шт., круг " + (round + 1) + ")…");
        for (let i = 0; i < fresh.length; i++){
          tried.push(fresh[i]);
          const outDir = path.join(tmpDir, "x" + round + "_" + i);
          const r2 = spawnSync(sz, ["x", "-y", "-o" + outDir, fresh[i]], { encoding: "utf8", timeout: EXTRACT_MS });
          if (r2.error || r2.status !== 0){ try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (x){} }
        }
        exe = findChromeExe(tmpDir);
      }
      if (exe) exe = normalizeWinTree(tmpDir, exe, tried) || exe;
      if (!exe){
        if (z.error || z.status !== 0)
          throw new Error(said + "; распаковщик не смог вскрыть дистрибутив — код " +
                          (z.error ? z.error.message : z.status) +
                          (z.stderr ? "; " + String(z.stderr).slice(-200) : ""));
        throw new Error(said + "; распаковщик вскрыл " + tried.length + " архив(ов), но chrome.exe не найден — в распаковке: " + treeList());
      }
      log("браузер приложения: свой 7z вытащил chrome.exe там, где msiexec не смог", "warn");
    }
    try { fs.unlinkSync(msiLog); } catch (x){}
    return exe;
  }
  const entry = debDataTar(fs.readFileSync(pkgPath));
  if (!entry) throw new Error("в deb нет data.tar — пакет повреждён");
  const suffix = entry.name === "data.tar" ? "" : entry.name.slice("data.tar".length);   // .xz/.gz/.bz2
  const tarPath = path.join(path.dirname(pkgPath), ".data.tar" + suffix);
  fs.writeFileSync(tarPath, fs.readFileSync(pkgPath).subarray(entry.at, entry.at + entry.size));
  log("браузер приложения: распаковываю deb (tar" + (suffix || "") + ", без установки в систему)…");
  const flag = suffix === ".xz" ? "J" : suffix === ".gz" ? "z" : suffix === ".bz2" ? "j" : "";
  const r = spawnSync("tar", ["-x" + flag + "f", tarPath, "-C", tmpDir], { encoding: "utf8", timeout: EXTRACT_MS });
  try { fs.unlinkSync(tarPath); } catch (x){}
  if (r.error || r.status !== 0)
    throw new Error("tar не распаковал deb — код " + (r.error ? r.error.message : r.status) +
                    (r.stderr ? "; " + String(r.stderr).slice(-300) : ""));
  const exe = path.join(tmpDir, "opt", "google", "chrome", "google-chrome");
  if (!fs.existsSync(exe)) throw new Error("в распакованном deb нет opt/google/chrome/google-chrome");
  return exe;
}

// chrome.exe где бы он ни лежал в распакованном MSI (таблица Directory
// решает сама); приоритет — привычный Google/Chrome/Application
function findChromeExe(root){
  const found = [];
  (function walk(dir, depth){
    if (depth > 8 || found.length > 3) return;
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e){ return; }
    for (const n of names){
      const p = path.join(dir, n);
      let st = null;
      try { st = fs.lstatSync(p); } catch (e){ continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else if (/^chrome\.exe$/i.test(n)) found.push(p);
    }
  })(root, 0);
  const good = found.find((p) => /Application/i.test(p));
  return good || found[0] || null;
}

// кандидаты на архив внутри распаковки: .cab/.7z/.zip, большие файлы без
// расширения (потоки MSI) и большие .exe (SFX-инсталляторы). Настоящие файлы
// Chrome (dll/pak и прочие мелкие exe) не трогаем
function archiveCandidates(root){
  const out = [];
  (function walk(d, depth){
    if (depth > 6 || out.length > 12) return;
    let names = [];
    try { names = fs.readdirSync(d); } catch (e){ return; }
    for (const n of names){
      const p = path.join(d, n);
      let st = null;
      try { st = fs.statSync(p); } catch (e){ continue; }
      if (st.isDirectory()) walk(p, depth + 1);
      else {
        const isArchive = /\.(cab|7z|zip)$/i.test(n);
        const noExt = !/\.[a-z0-9]{1,5}$/i.test(n);
        const bigSfx = st.size > 100 * 1048576 && /\.exe$/i.test(n);
        if ((isArchive || noExt || bigSfx) && st.size > 8 * 1048576) out.push(p);
      }
    }
  })(root, 0);
  return out;
}

// ---- распаковка ZIP (дистрибутив Chrome for Testing) ------------------------------
// Обычный zip без вложенных слоёв: оглавление в конце файла, методы 0 (без
// сжатия) и 8 (deflate). Внешние распаковщики (7z, msiexec, tar) не нужны —
// работает везде, где работает сам помощник
function unzipTo(zipPath, outDir, log){
  const buf = fs.readFileSync(zipPath);
  // конец оглавления (PK\x05\x06) ищем с хвоста: перед ним до 64 КБ комментария
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--){
    if (buf.readUInt32LE(i) === 0x06054b50){ eocd = i; break; }
  }
  if (eocd < 0) throw new Error("в zip нет оглавления — файл повреждён");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (p === 0xffffffff) throw new Error("zip64 не поддерживается — файл повреждён");
  fs.mkdirSync(outDir, { recursive: true });
  let done = 0;
  for (let i = 0; i < count; i++){
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("запись оглавления не на месте — zip повреждён");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    p += 46 + nlen + elen + clen;
    if (off === 0xffffffff || csize === 0xffffffff || usize === 0xffffffff)
      throw new Error("zip64 не поддерживается — файл повреждён");
    if (/\/$/.test(name)) continue;                              // каталоги
    if (/(^|\/)\.\.(\/|$)/.test(name) || /\\/.test(name)) continue; // наружу не выходим
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error("локальный заголовок не на месте — zip повреждён");
    const ln = buf.readUInt16LE(off + 26), le = buf.readUInt16LE(off + 28);
    const from = off + 30 + ln + le;
    const data = buf.subarray(from, from + csize);
    let out;
    if (method === 0) out = data;
    else if (method === 8) out = zlib.inflateRawSync(data);
    else throw new Error("в zip неизвестный метод сжатия " + method + " (" + name + ")");
    if (out.length !== usize) throw new Error("размер файла в zip не сошёлся (" + name + ")");
    const dst = path.join(outDir, name.split("/").join(path.sep));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, out);
    done++;
  }
  if (log) log("zip распакован: записей " + done);
}

// выравниваем дерево под то, что ждёт exeOf: Google/Chrome/Application/chrome.exe
// прямо в корне распаковки, и убираем мусор от промежуточных распаковок
function normalizeWinTree(root, exe, tried){
  const rel = path.relative(root, exe).split(path.sep);
  let gi = -1;
  for (let i = 0; i + 2 < rel.length; i++){
    if (/^google$/i.test(rel[i]) && /^chrome$/i.test(rel[i + 1]) && /^application$/i.test(rel[i + 2])){ gi = i; break; }
  }
  try {
    if (gi < 0){
      // плоская распаковка (Chrome-bin/<версия>/…): всё, что рядом с chrome.exe,
      // и есть Application
      const from = path.dirname(exe);
      if (path.relative(from, root) === "") return null;
      const appDir = path.join(root, "Google", "Chrome", "Application");
      fs.mkdirSync(appDir, { recursive: true });
      for (const n of fs.readdirSync(from)) fs.renameSync(path.join(from, n), path.join(appDir, n));
    } else if (gi > 0){
      // хвост Google/Chrome/Application уже есть — поднимаем содержимое корня-обёртки
      const src = path.resolve(root, ...rel.slice(0, gi));
      for (const n of fs.readdirSync(src)) fs.renameSync(path.join(src, n), path.join(root, n));
      fs.rmSync(src, { recursive: true, force: true });
    }
    // распакованные архивы и их короткие папки x0_0… больше не нужны
    for (const n of fs.readdirSync(root)){
      if (/^x\d+_\d+$/.test(n)) fs.rmSync(path.join(root, n), { recursive: true, force: true });
    }
    for (const p of tried || []){ try { fs.rmSync(p, { force: true }); } catch (e){} }
  } catch (e){ return null; }
  return findChromeExe(root);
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

// окружение своего Chrome: скачать официальный дистрибутив, распаковать в свою
// папку, принять решение. probe — приёмочный запуск (по умолчанию настоящий,
// см. probeBrowser; тесты подменяют). Установка и обновление — только вручную,
// кнопками в настройках приложения; автоматического режима нет
function createBrowserEnv(o){
  o = o || {};
  const log = o.log || function(){};
  const osName = o.os || process.platform;
  const platform = o.platform != null ? o.platform : chromePlatform(o.os, o.arch);
  const dir = path.join(o.dataDir || dataDir(), BROWSER_DIR);
  const stateFile = path.join(dir, "installed.json");

  function readState(){
    try {
      const j = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      // решения прежних версий (со счётчиками и автообновлением) читаем без них
      return { current: String(j.current || ""), previous: String(j.previous || ""),
               currentAt: Number(j.currentAt) || 0 };
    } catch (e){
      return { current: "", previous: "", currentAt: 0 };
    }
  }
  function writeState(s){
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(s));
  }
  // где лежит браузер версии: у MSI — Google/Chrome/Application, у deb — opt/google/chrome
  function exeOf(version){
    return path.join(dir, version,
                     osName === "win32" ? path.join("Google", "Chrome", "Application", "chrome.exe")
                                        : path.join("opt", "google", "chrome", "google-chrome"));
  }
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
  // установка Chrome for Testing: описание канала → прямой zip → своя
  // распаковка → приёмочный запуск → атомарная замена. Версия — из описания
  // канала: запускать ради неё распакованный exe не нужно
  async function installCft(onProgress, onPhase, probe){
    const phase = function(p){ if (onPhase) onPhase(p); };
    const jsonPath = path.join(dir, ".cft.json");
    const zipPath = path.join(dir, ".download.zip");
    const tmpDir = path.join(dir, ".unpack-" + Date.now());
    try {
      phase("download");
      await downloadFile(cftJsonUrl(o.urlBase), jsonPath, {
        maxBytes: 4 * 1024 * 1024, minBytes: 0, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs });
      let pick = null;
      try { pick = cftPick(JSON.parse(fs.readFileSync(jsonPath, "utf8")), platform); }
      catch (e){ pick = null; }
      if (!pick || !/^[\w.+-]{2,40}$/.test(pick.version))
        throw new Error("в описании канала нет Chrome для " + platform);
      log("браузер приложения: качаю Chrome for Testing " + pick.version + " (прямой zip)…");
      const d = await downloadFile(pick.url, zipPath, {
        maxBytes: o.maxBytes || DL_MAX_BYTES, minBytes: o.minBytes != null ? o.minBytes : DL_MIN_BYTES,
        onProgress: onProgress, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs });
      log("браузер приложения: скачал " + Math.round(d.bytes / 1048576) + " МБ");
      phase("unpack");
      unzipTo(zipPath, tmpDir, log);
      const exe0 = findChromeExe(tmpDir);
      if (!exe0) throw new Error("в zip нет chrome.exe");
      const exe = normalizeWinTree(tmpDir, exe0, []) || exe0;
      phase("verify");
      log("браузер приложения: проверяю приёмочным запуском…");
      const okRun = await (probe || o.probe || probeBrowser)(exe, { log: log });
      if (!okRun) throw new Error("скачанный Chrome не прошёл приёмочный запуск — попробуйте ещё раз");
      const dst = path.join(dir, pick.version);
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch (e){}
      fs.renameSync(tmpDir, dst);
      const s = readState();
      const prev = (s.current && s.current !== pick.version && hasVersion(s.current)) ? s.current : "";
      writeState({ current: pick.version, previous: prev, currentAt: Date.now() });
      prune();
      log("браузер приложения: Chrome " + pick.version + " установлен в папку помощника" +
          (prev ? " (прежний " + prev + " — запасной)" : ""));
      return { version: pick.version, exe: exeOf(pick.version) };
    } finally {
      try { fs.unlinkSync(zipPath); } catch (e){}
      try { fs.unlinkSync(jsonPath); } catch (e){}
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e){}
    }
  }

  // установка: дистрибутив → распаковка → приёмочный запуск → атомарная замена.
  // Прежняя версия остаётся запасной (на случай обновления при живом окне —
  // папки работающего Chrome на Windows не удалить, prune оставит её на потом).
  // onPhase — «download | unpack | verify» для настроек приложения.
  // Windows: обычный Chrome — основной канал, как в 3.9–3.12 и как
  // договорились: официальный MSI (msiexec /a, при отказе — свой 7z из архива
  // приложения, MSI с 2025 года не отдаёт файлы административной установкой).
  // Не вышел — Chrome for Testing: тот же официальный Chrome той же версии
  // прямым zip (запасной канал). Linux — deb, как раньше
  async function install(onProgress, onPhase, probe){
    if (!platform) throw new Error("для этой системы своего Chrome нет — остаются системные браузеры");
    const phase = function(p){ if (onPhase) onPhase(p); };
    // хвосты прошлой попытки (прерванная установка, выключенное питание):
    // чистим, чтобы каждая попытка начиналась с чистой папки
    try {
      for (const n of fs.readdirSync(dir)){
        if (/^\.(unpack-|download\.|cft\.json|data\.tar|msiexec\.log)/.test(n))
          try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch (x){}
      }
    } catch (x){}
    // обычный Chrome: официальный дистрибутив dl.google.com (Windows — MSI,
    // Linux — deb) → распаковка → приёмочный запуск → атомарная замена
    async function installPackage(){
      phase("download");
      const url = chromePackageUrl(platform, o.urlBase);
      const pkgPath = path.join(dir, osName === "win32" ? ".download.msi" : ".download.deb");
      const tmpDir = path.join(dir, ".unpack-" + Date.now());
      try {
        log("браузер приложения: скачиваю Google Chrome (" + (osName === "win32" ? "MSI" : "deb") + ") с dl.google.com…");
        const d = await downloadFile(url, pkgPath, {
          maxBytes: o.maxBytes || DL_MAX_BYTES,
          minBytes: o.minBytes != null ? o.minBytes : DL_MIN_BYTES,
          onProgress: onProgress, fetchImpl: o.fetchImpl, timeoutMs: o.timeoutMs
        });
        log("браузер приложения: скачал " + Math.round(d.bytes / 1048576) + " МБ");
        phase("unpack");
        const exe = extractPackage(pkgPath, tmpDir, osName, log);
        phase("verify");
        log("браузер приложения: проверяю приёмочным запуском…");
        const okRun = await (probe || o.probe || probeBrowser)(exe, { log: log });
        if (!okRun) throw new Error("скачанный Chrome не прошёл приёмочный запуск — попробуйте ещё раз");
        const version = browserVersion(exe) || "";
        if (!/^[\w.+-]{2,40}$/.test(version)) throw new Error("не удалось понять версию Chrome (" + JSON.stringify(version) + ")");
        const dst = path.join(dir, version);
        try { fs.rmSync(dst, { recursive: true, force: true }); } catch (e){}
        fs.renameSync(tmpDir, dst);
        const s = readState();
        const prev = (s.current && s.current !== version && hasVersion(s.current)) ? s.current : "";
        writeState({ current: version, previous: prev, currentAt: Date.now() });
        prune();
        log("браузер приложения: Google Chrome " + version + " установлен в папку помощника" +
            (prev ? " (прежний " + prev + " — запасной)" : ""));
        return { version: version, exe: exeOf(version) };
      } finally {
        try { fs.unlinkSync(pkgPath); } catch (e){}
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e){}
      }
    }
    if (osName === "win32"){
      try {
        return await installPackage();
      } catch (e){
        log("браузер приложения: официальный MSI не получился (" +
            String(e && e.message || e).slice(0, 160) + ") — пробую Chrome for Testing", "warn");
        try {
          return await installCft(onProgress, onPhase, probe);
        } catch (e2){
          throw e;   // в ошибке показываем причину основного канала (MSI)
        }
      }
    }
    return await installPackage();
  }
  // удалить свой Chrome целиком (версии и решение) — сессию и окно закрывает
  // вызывающий: окружение про процессы не знает
  function remove(){
    fs.rmSync(dir, { recursive: true, force: true });
    log("браузер приложения: свой Chrome удалён");
  }
  // на диске — текущая и предыдущая версии, остальное убираем; занятую
  // (работающую) папку удалить не выйдет — оставим молча, до следующего раза
  function prune(){
    const s = readState();
    const keep = [s.current, s.previous].filter(Boolean);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e){}
    for (const n of names)
      if (/^\d+\.\d+\.\d+\.\d+$/.test(n) && !keep.includes(n)){
        try { fs.rmSync(path.join(dir, n), { recursive: true, force: true }); } catch (e){}
      }
  }
  function status(){
    const s = readState();
    return { current: installed() ? s.current : "", previous: s.previous,
             platform: platform || null, dir: dir, currentAt: s.currentAt };
  }
  return { installed: installed, install: install, remove: remove,
           status: status, exeOf: exeOf, dir: dir, platform: platform || null };
}

// приёмочный запуск версии: браузер поднимается без окна, с одноразовым
// профилем во временной папке, и закрывается — порт отладки ответил, значит
// бинарнику можно верить. Не-браузер падает быстро и честно — false
async function probeBrowser(exe, o){
  o = o || {};
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-probe-"));
  try {
    const b = await launchBrowser({ path: exe, name: "Chrome (свой)", profile: profile,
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
const COLLECT_EXPR = "(function(){ try { var p = window.FSBridge.buildPayload(window.FSBridge.collect()); " +
                     "return JSON.stringify({ ok: 1, url: location.href, wd: navigator.webdriver, p: p, " +
                     "d: p.items.length ? null : window.FSBridge.pageDiag(document) }); } " +
                     "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";

// проверка цен (3.12) — «как человек»: какие ссылки выдачи открыть за ценами
// (pickProductTargets), цена со страницы товара (productCollect: JSON-LD /
// микро-разметка / OG / текст — стандарты, вёрстку не разбираем). Страницы
// товаров открываются в отдельных фоновых вкладках, по несколько сразу
const SCROLL_EXPR = "(function(){ try { var h = Math.max(document.body ? document.body.scrollHeight : 0, " +
                    "document.documentElement ? document.documentElement.scrollHeight : 0); window.scrollTo(0, h); return '1'; } " +
                    "catch (e) { return '0'; } })()";
const PRODUCT_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, url: location.href, p: window.FSBridge.productCollect() }); } " +
                     "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
// страница товара без цены: почему (антибот — та же таблица, что на странице,
// core.js detectBlock) и есть ли на ней форма поиска магазина (реестр)
const PAGE_MARK_EXPR = "(function(){ try { var d = document; return JSON.stringify({ ok: 1, " +
                       "why: (window.FSCore && window.FSCore.detectBlock) ? (window.FSCore.detectBlock(d.documentElement.outerHTML) || \"\") : \"\", " +
                       "f: window.FSBridge.detectSearchForm(d) }); } " +
                       "catch (e) { return JSON.stringify({ ok: 0 }); } })()";

async function evaluate(cdp, sessionId){
  const r = await cdp.send("Runtime.evaluate", { expression: COLLECT_EXPR, returnByValue: true }, sessionId, 15000);
  const v = r.result && r.result.value;
  if (r.exceptionDetails || typeof v !== "string") throw new Error("страница не ответила на сбор данных");
  const j = JSON.parse(v);
  if (!j.ok) throw new Error("сбор на странице: " + j.error);
  return j;   // { url, p }
}
// произвольное выражение, которое возвращает JSON-строку (кликовый проход)
async function evalJson(cdp, sessionId, expr){
  const r = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId, 15000);
  const v = r.result && r.result.value;
  if (r.exceptionDetails || typeof v !== "string") throw new Error("страница не ответила");
  return JSON.parse(v);
}
function score(p){
  return (p.items ? p.items.length : 0) + (p.ai && p.ai.text ? 2 : 0);
}

// честная причина «выдачи нет» — те же маркеры, что на странице (core.js
// detectBlock): капча, согласие, JS-заглушка. Причину видим и пользователь
let FC = null;
function coreLib(){
  if (!FC){
    const ctx = vm.createContext({});
    vm.runInContext(libSource("core.js"), ctx, { filename: "core.js" });
    FC = ctx.FSCore;
    if (!FC || typeof FC.detectBlock !== "function") throw new Error("core.js не собрался в FSCore");
  }
  return FC;
}
// библиотека моста на стороне Node (3.18): выбор ссылок для проверки цен —
// pickProductTargets — от документа выдачи не зависит, поэтому считается здесь,
// на тех же файлах, что внедряются в страницы: выдача из кэша (M1) проверяет
// цены вообще без вкладки выдачи
let FBL = null;
function bridgeLib(){
  if (!FBL){
    const ctx = vm.createContext({});
    vm.runInContext(libSource("bridge-lib.js"), ctx, { filename: "bridge-lib.js" });
    FBL = ctx.FSBridge;
    if (!FBL || typeof FBL.pickProductTargets !== "function") throw new Error("bridge-lib.js не собрался в FSBridge");
  }
  return FBL;
}
function blockReason(html){
  const why = coreLib().detectBlock(html || "");
  return why ? why.split(" — ")[0] : null;   // «капча (антибот)» — без второй части
}
// реестр магазинов на стороне Node: тот же registry.js, что подключает страница
let RG = null;
function registryLib(){
  if (!RG){
    const ctx = vm.createContext({});
    vm.runInContext(libSource("registry.js"), ctx, { filename: "registry.js" });
    RG = ctx.FSRegistry;
    if (!RG || typeof RG.learn !== "function") throw new Error("registry.js не собрался в FSRegistry");
  }
  return RG;
}
// планировщик на стороне Node (обновлению реестра при запуске нужно знать,
// какой запрос считать покупкой и какой текст нести в магазины); библиотеки —
// те же файлы, что подключает страница, в пустом контексте
let PL = null;
function plannerLib(){
  if (!PL){
    const ctx = vm.createContext({});
    ["filter-core.js", "core.js", "registry.js"].forEach((n) => vm.runInContext(libSource(n), ctx, { filename: n }));
    ctx.window = ctx;                 // planner.js ждёт window.FilterCore и window.FSRegistry
    vm.runInContext(libSource("planner.js"), ctx, { filename: "planner.js" });
    PL = ctx.FSPlanner;
    if (!PL || typeof PL.buildPlan !== "function") throw new Error("planner.js не собрался в FSPlanner");
  }
  return PL;
}
function plannerPlan(q){
  try { return plannerLib().buildPlan(String(q || "")); } catch (e){ return null; }
}

// один источник: навигация → ожидание загрузки → опрос collect() → лучший отчёт.
// Опрос начинается сразу: результаты могут появиться раньше события load, а
// после load страница может дорисовывать выдачу ещё секунду-две. Витрины
// помощник пролистывает (лента подгружает карточки к низу страницы); пустая
// выдача без причины (ни капчи, ни «ничего не найдено») загружается повторно —
// как это делает человек, — а в отчёте остаётся диагностика страницы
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
  let best = null, bestUrl = "", goodSince = 0, lastErr = "", diag = null;
  let prevLen = -1, stillSince = 0, wd = null, scrolls = 0, scrollAt = 0;
  // выдача площадки (Ozon, Яндекс Маркет, Авито…) рисуется на клиенте дольше
  // выдачи поисковика: каталог дорисовывается и через пару секунд после load —
  // ждём щедрее, как человек, у которого лента «крутится»
  const feed = src.id === "shop" || FEED_IDS.indexOf(src.id) >= 0;
  const stillMs = feed ? STILL_FEED_MS : STILL_MS;
  const afterMs = feed ? AFTER_FEED_MS : AFTER_LOAD_MS;
  // листаем витрину или выдачу, где мало результатов: остальные строки выдачи
  // ведёт отдельная страница (src.page2), её не скроллируем
  const scrolling = function(){ return !!src.feed || score(best) < GOOD_ITEMS; };
  while (Date.now() - t0 < NAV_MS && !job.cancelled && !b.dead){
    let j = null;
    try { j = await evaluate(cdp, sessionId); lastErr = ""; }
    catch (e){ lastErr = e.message; }
    if (j){
      wd = j.wd;
      if (j.d) diag = j.d;
      const hLen = String(j.p.html || "").length;
      // страница может дозревать: парсер стоял на скрипте в голове (медленная
      // сеть, капча), первый опрос взял огрызок — при том же счёте берём более
      // полный документ, а не первый срез
      if (!best || score(j.p) > score(best) ||
          (score(j.p) === score(best) && hLen > String(best.html || "").length)){ best = j.p; bestUrl = j.url; }
      goodSince = (score(best) >= GOOD_ITEMS) ? (goodSince || Date.now()) : 0;
      if (loadedAt && scrolls < SCROLLS && scrolling() && Date.now() - (scrollAt || loadedAt) >= SCROLL_STEP_MS){
        scrolls++; scrollAt = Date.now();
        try { await cdp.send("Runtime.evaluate", { expression: SCROLL_EXPR }, sessionId, 5000); } catch (e){}
      }
      // после загрузки страница без результатов, которая не меняется (капча,
      // согласие, пустая выдача), — ждать нечего; но выдачу, которую страница
      // дорисовывает чуть позже (изменилась длина html — счёттер заново),
      // ещё успеваем подобрать
      const len = j.p.items.length ? -1 : hLen;
      if (loadedAt && score(best) === 0 && len === prevLen){ stillSince = stillSince || Date.now(); }
      else stillSince = 0;
      prevLen = len;
      const more = loadedAt && scrolls < SCROLLS && scrolling();   // листание не закончено
      if (stillSince && Date.now() - stillSince >= stillMs && !more) break;
    }
    if (goodSince && Date.now() - goodSince >= SETTLE_MS && !(loadedAt && scrolls < SCROLLS && scrolling())) break;
    if (loadedAt && Date.now() - loadedAt > afterMs) break;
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
  // пустой отчёт с маркерами капчи — не «0 результатов», а честная причина:
  // свой Chrome покажет вкладку пользователю и продолжит после проверки
  if (!score(best)){
    const why = blockReason(best.html || "");
    if (why) return { state: "blocked", error: why, ms: ms, payload: best };
  }
  const empty = !score(best) ? (coreLib().detectEmpty(best.html || "") || "") : "";
  // выдача пуста, а причины на странице нет: одна повторная загрузка — так
  // человек обновляет зависшую страницу; после повтора отчёт честный
  if (!score(best) && !empty && loadedAt && !src.retried && !job.cancelled && !b.dead){
    await sleep(RETRY_MS);
    return visitSource(b, sessionId, Object.assign({}, src, { retried: true }), job);
  }
  const r = { state: "ok", payload: best, url: bestUrl, items: best.items.length, ms: ms, loaded: !!loadedAt, webdriver: wd };
  if (!score(best)){
    // что помощник увидел на странице: заголовок, число ссылок и заголовков,
    // статус ответа — по ним понятно, изменилась вёрстка или страница пуста
    r.empty = empty;
    r.diag = diag || null;
    r.note = empty || (diag ? "страница «" + (diag.t || "без заголовка") + "»: ссылок " + diag.a +
      ", заголовков " + diag.h3 + (diag.st ? ", статус " + diag.st : "") : "");
  }
  return r;
}

function describeResult(r){
  if (r.state === "ok") return r.items + " результатов" +
    (r.cached != null ? " из кэша (" + r.cached + " мин назад)" : " за " + (r.ms / 1000).toFixed(1) + " с") +
    (r.items ? "" : " — " + (r.empty || "вёрстка выдачи не распознана (" + (r.note || "страница без результатов") + ")"));
  if (r.state === "blocked") return "антибот (" + (r.error || "капча") + ")";
  if (r.state === "product") return "цена со страницы товара";
  if (r.state === "checked") return "страница товара без цены";
  return "не вышло (" + (r.ms / 1000).toFixed(1) + " с) — " + r.error;
}

// ---- проверка запроса /search ------------------------------------------------------
//.sources: [{ id, url, page?, page2? }] или [{ id: "shop", host, url, name }]
//(магазин из реестра). Адрес источника обязан принадлежать источнику с этим id
//(та же таблица хостов, что в bridge-lib.js); адрес магазина — тому же хосту;
//не более MAX_SOURCES
function urlOk(u, what){
  if (u.protocol !== "http:" && u.protocol !== "https:") return what + ": адрес не http(s)";
  if (u.username || u.password) return what + ": адрес с логином и паролем не принимается";
  return "";
}
function parseUrl(s){
  try { return new URL(String(s)); } catch (e){ return null; }
}
function validateSearch(body){
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "тело запроса — объект JSON" };
  const sid = String(body.sid == null ? "" : body.sid);
  if (!SID_RE.test(sid)) return { error: "sid — 1–64 знака [A-Za-z0-9_-]" };
  const q = String(body.q == null ? "" : body.q).slice(0, 500);
  if (!Array.isArray(body.sources) || !body.sources.length) return { error: "sources — непустой массив" };
  if (body.sources.length > MAX_SOURCES) return { error: "источников не больше " + MAX_SOURCES };
  const R = registryLib(), FB2 = bridge();
  const sources = [], seen = {};
  for (const s of body.sources){
    const id = String((s && s.id) || ""), url = String((s && s.url) || "");
    if (id === "shop"){
      // магазин из реестра: ищем по его собственному адресу поиска. Хост —
      // только магазин (не поисковик, не локальная сеть), адрес — на нём же
      const host = R.normHost(s && s.host);
      const label = "магазин " + (host || String((s && s.host) || "").slice(0, 60));
      if (!R.isShopHost(host)) return { error: label + ": хост не подходит" };
      const u = parseUrl(url);
      if (!u) return { error: label + ": адрес не разбирается" };
      const bad = urlOk(u, label);
      if (bad) return { error: bad };
      if (R.normHost(u.hostname) !== host) return { error: label + ": адрес не на этом хосте (" + u.hostname + ")" };
      if (seen["shop:" + host]) continue;
      seen["shop:" + host] = 1;
      // метка страницы магазина: по ней сбор на странице (bridge-lib collect)
      // разбирает витрину как каталог, а не как выдачу поисковика
      u.searchParams.set("fsx", "1");
      sources.push({ id: "shop", host: host, name: String((s && s.name) || "").replace(/\s+/g, " ").trim().slice(0, 80) || host,
                     url: u.href.slice(0, 4000), page: 1, page2: "", feed: true });
      continue;
    }
    if (!SOURCE_IDS.includes(id)) return { error: "источник «" + id + "» помощнику не известен" };
    const page = Math.max(1, Math.min(2, parseInt(s && s.page, 10) || 1));
    if (seen[id + "|" + page]) continue;         // тот же источник и страница дважды — один раз
    const u = parseUrl(url);
    if (!u) return { error: id + ": адрес не разбирается" };
    const bad = urlOk(u, id);
    if (bad) return { error: bad };
    if (FB2.detectSrcFromHost(u.hostname) !== id)
      return { error: id + ": адрес не принадлежит этому источнику (" + u.hostname + ")" };
    // вторая страница выдачи — по тому же источнику; помощник зайдёт на неё,
    // когда на первой достаточно результатов
    let page2 = "";
    if (s && s.page2){
      const u2 = parseUrl(s.page2);
      if (!u2 || urlOk(u2, id) || FB2.detectSrcFromHost(u2.hostname) !== id)
        return { error: id + ": адрес второй страницы не принадлежит этому источнику" };
      page2 = u2.href.slice(0, 4000);
    }
    seen[id + "|" + page] = 1;
    sources.push({ id: id, url: u.href.slice(0, 4000), page: page, page2: page2, feed: FEED_IDS.includes(id) });
  }
  if (!sources.length) return { error: "sources — непустой массив" };
  // регион пользователя («город, область») — реестр обновляется по нему:
  // поисковики показывают магазины, которые продают рядом
  const region = String(body.region == null ? "" : body.region).replace(/\s+/g, " ").trim().slice(0, 60);
  // noEarlyStop — обойти все источники, даже когда подтверждённых цен достаточно
  return { sid: sid, q: q, region: region, sources: sources, noEarlyStop: body.noEarlyStop === true };
}

// ---- помощник: HTTP API + очередь поисков ------------------------------------------
function createHelper(opts){
  opts = Object.assign({ port: DEFAULT_PORT, host: "127.0.0.1", origins: [], browser: null, browserArgs: [],
                         headless: null, dataDir: null, pause: 1500, quiet: false, noBrowser: false,
                         noUpdate: false, latestUrl: null,
                         // обновление реестра магазинов при запуске (main включает;
                         // в тестах выключено) и адрес архива для истории цен
                         registryRefresh: false, archiveBase: null,
                         // внутренние ручки для тестов (как latestUrl): подменить
                         // адрес дистрибутива Chrome, минимальный размер пакета
                         // и приёмочный запуск
                         browserUrlBase: null, browserProbe: null, browserMinBytes: null }, opts || {});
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
  // браузер обхода «вручную указанный» — только для отладки и тестов
  // (--browser / FS_BROWSER); список уезжает в /ping для настроек приложения.
  // Системные браузеры пользователя не ищем вовсе: обход — только свой Chrome
  const browsers = opts.noBrowser ? [] : browserCandidates(opts);
  // свой Chrome: установлен и не выбран вручную —
  // он основной: помощник владеет бинарником и профилем целиком, один браузер
  // живёт всю сессию (окно приложения + обход фоновыми вкладками). Ручной выбор
  // (--browser, FS_BROWSER) важнее; в /ping свой — первый пункт списка
  const env = opts.noBrowser ? null : createBrowserEnv({ dataDir: opts.dataDir || dataDir(), log: log,
                                                          urlBase: opts.browserUrlBase,
                                                          minBytes: opts.browserMinBytes,
                                                          probe: opts.browserProbe });
  const emb = (!opts.noBrowser && !opts.browser && env) ? env.installed() : null;
  const useEmbedded = !!emb;
  const found = useEmbedded
    ? { name: "Chrome (свой)", path: emb.exe, version: emb.version, embedded: true }
    : (browsers.length ? browsers[0] : null);
  // профиль сессии своего Chrome: один на окно и обход, живёт в папке данных
  const appProfile = path.join(opts.dataDir || dataDir(), "browser-profile");
  const H = {
    opts: opts, log: log, headless: headless,
    browser: found ? { name: found.name, path: found.path,
                       version: found.embedded ? found.version : browserVersion(found.path),
                       embedded: !!found.embedded } : null,
    browsers: (useEmbedded ? [{ name: "Chrome (свой)", path: emb.exe, version: emb.version, embedded: true }] : [])
              .concat(browsers),
    profileDir: useEmbedded ? appProfile : profileDirOf(opts, found),
    inject: null, update: null,
    jobs: new Map(), order: [], current: null, chain: Promise.resolve(),
    server: null, port: null, listening: false, startedAt: 0, lines: lines,
    // окно приложения: открыли сами / страница приложения дышит / когда дышала последний раз
    ui: { opened: false, seen: false, last: 0 },
    start: start, stop: stop, startJob: startJob, cancelJob: cancelJob, ping: ping, jobView: jobView,
    startAppWindow: startAppWindow, refreshRegistry: refreshRegistry, historyView: historyView, registryFull: registryFull,
    appendPrice: appendPrice, learnStore: learnStore
  };

  // ---- сессия своего Chrome (режим embedded) ---------------------------------
  // Один свой Chrome на всю сессию: окно приложения открывается вместе с
  // приложением и держит браузер, пока открыто; обход источников — фоновые
  // вкладки того же браузера (Target.createTarget). Между поисками ничего не
  // перезапускается — профиль не может оказаться занят, handoff невозможен.
  // Без окна (headless-система, --no-window) браузер поднимается без головы к
  // первому поиску и живёт до остановки. Смерть окна в середине поиска поиск не
  // роняет: браузер перезапускается без головы и доходит оставшиеся источники
  let appB = null;         // живая сессия (handle launchBrowser с полем session)
  let appWindow = false;   // сессия поднята окном приложения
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
    // окно — лицо приложения: поднимаем упорно. Застрявшая блокировка профиля
    // (хвост прошлого запуска) даёт мигающие окна, которые тут же гаснут —
    // после двух неудач профиль откладываем в сторону и начинаем с чистого;
    // не открылось и после этого — работаем без окна и пробуем ещё раз в фоне
    let quarantined = false;
    for (let attempt = 1; attempt <= 3; attempt++){
      try {
        appB = await launchApp(true);
        appWindow = true;
        H.ui.opened = true;
        log("свой Chrome: окно приложения открыто — обход пойдёт фоновыми вкладками того же окна");
        return appB;
      } catch (e){
        appB = null; appWindow = false;
        const why = e.message;
        if (attempt === 2 && !quarantined && fs.existsSync(appProfile)){
          let nonEmpty = false;
          try { nonEmpty = fs.readdirSync(appProfile).length > 0; } catch (x){}
          if (nonEmpty){
            const bad = appProfile + ".bad-" + Date.now();
            try {
              fs.renameSync(appProfile, bad);
              quarantined = true;
              log("профиль своего Chrome не поднялся дважды — откладываю его (" + path.basename(bad) + ") и начинаю с чистого", "warn");
            } catch (x){ break; }   // профиль занят живым браузером — повторами не поможем
          }
        }
        if (attempt === 3){
          log("окно приложения не открылось (" + why + ") — работаю без окна, попробую ещё через 20 с", "warn");
          const t = setTimeout(() => { startAppWindow(); }, 20000);
          if (t.unref) t.unref();
        } else await sleep(600);
      }
    }
    return null;
  }
  // сессия для поиска: жива — она; умерла (закрыли окно) — без головы заново
  async function ensureApp(){
    if (appAlive()) return appB;
    if (appB)
      log("свой Chrome закрылся" + (appWindow ? " вместе с окном приложения" : "") +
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

  // ---- свой Chrome: установка и удаление — вручную, из настроек приложения ------------
  // Никакого автоматического скачивания: приложение честно показывает, что
  // своего Chrome ещё нет, и ставит его кнопкой (первый запуск — то же окно
  // установки в системном браузере). Дистрибутив — официальный Google Chrome,
  // распаковка в папку помощника, система не трогается
  let browserDl = null;           // { phase, received, total } — прогресс в /ping и настройках
  let browserBusy = false;        // одна установка одновременно
  let browserManual = !!opts.browser;   // браузер выбрали руками (--browser или в приложении)
  function browserDlView(){
    if (!browserDl) return null;
    return { phase: browserDl.phase, received: browserDl.received, total: browserDl.total,
             percent: browserDl.total ? Math.min(100, Math.round(browserDl.received / browserDl.total * 100)) : null };
  }
  // установка по кнопке: качает дистрибутив, распаковывает, проверяет и
  // переключает поиск на свой Chrome; окно приложения открывается сразу
  async function browserInstall(){
    if (!env || browserBusy) return { ok: false, error: "установка уже идёт" };
    browserBusy = true;
    try {
      browserDl = { phase: "download", received: 0, total: 0 };
      const r = await env.install(
        (received, total) => { browserDl = { phase: "download", received: received, total: total }; },
        (phase) => { browserDl = { phase: phase, received: browserDl.received, total: browserDl.total }; });
      browserDl = { phase: "done", received: 0, total: 0 };
      const emb2 = env.installed();
      if (!H.browsers.some((x) => x.path === emb2.exe)){
        H.browsers = [{ name: "Chrome (свой)", path: emb2.exe, version: r.version, embedded: true }].concat(H.browsers);
      }
      if ((!H.browser || !H.browser.embedded) && !browserManual){
        H.browser = { name: "Chrome (свой)", path: emb2.exe, version: r.version, embedded: true };
        H.profileDir = appProfile;
        H.warm = null;
        log("свой Chrome готов — поиск идёт уже в нём; окно приложения тоже");
        if (!H.headless && !opts.noWindow && !appWindow){ try { await startAppWindow(); } catch (e){} }
      } else {
        log("свой Chrome " + r.version + " готов — выберите его в настройках, если хотите переключиться");
      }
      return { ok: true, version: r.version };
    } catch (e){
      browserDl = { phase: "error", error: e.message, received: 0, total: 0 };
      log("установить свой Chrome не удалось (" + e.message + ") — работаю как есть", "warn");
      return { ok: false, error: e.message };
    } finally { browserBusy = false; }
  }

  // жизненный цикл: установка — фоновая работа, закрытое окно не должно её
  // убивать; первый запуск зовёт установку сам (окно установщика)
  H.browserInstall = browserInstall;
  H.browserInstallable = function(){ return !!env; };
  H.installing = function(){ return !!browserBusy; };

  function hostOk(h){
    return h === "127.0.0.1:" + H.port || h === "localhost:" + H.port || h === "[::1]:" + H.port;
  }
  function sourceName(id){ return SOURCE_NAMES[id] || id; }

  // отчёты источников, до которых поиск не дошёл (отмена, браузер закрылся)
  function failRest(job){
    const why = job.cancelled ? "отменено" : (job.error ? "помощник: " + job.error : "источник не обработан");
    for (const s of job.sources){
      if (!job.results.some((r) => r.id === s.id && (r.page || 1) === (s.page || 1) && (!s.host || r.host === s.host))){
        job.seq++;
        job.results.push({ seq: job.seq, id: s.id, page: s.page || 1, host: s.host || "", name: s.name || "", state: "err", error: why, ms: 0 });
        job.failed++;
      }
    }
  }
  // src — запись источника из job.sources: отчёт помнит источник, страницу
  // выдачи и (для магазина из реестра) его хост и название
  function pushResult(job, src, r){
    job.seq++;
    r.seq = job.seq; r.id = src.id; r.page = src.page || 1;
    if (src.host){ r.host = src.host; r.name = src.name || ""; }
    job.results.push(r);
    if (r.state === "ok") job.done++;
    else if (r.state === "product") job.products = (job.products || 0) + 1;  // цена со страницы товара
    else if (r.state === "checked") job.checked = (job.checked || 0) + 1;    // страница без цены — не сбой источника
    else if (r.state === "verify"){ /* просьба пройти проверку — событие, не отчёт */ }
    else job.failed++;
  }
  function srcLabel(src){
    return src.id === "shop" ? (src.name || src.host) :
           sourceName(src.id) + ((src.page || 1) > 1 ? " (страница " + src.page + ")" : "");
  }
  function summarize(job){
    let s = "отчётов " + job.done + ", ошибок " + job.failed + " из " + job.sources.length;
    if (job.products) s += ", цен с товаров " + job.products;
    if (job.checked) s += ", страниц без цены " + job.checked;
    return s;
  }

  // слепок страницы с нераспознанной вёрсткой: html уже лежит в payload — при
  // «0 результатов» сохраняем его на диск, чтобы по живой странице починить
  // разбор (без догадок). Держим последние десять, только страницы без результатов
  function saveSnapshot(job, src, r){
    try {
      if (r.state !== "ok" || r.items || !r.payload || !r.payload.html) return;
      const snapDir = path.join(dataDir(), "snapshots");
      fs.mkdirSync(snapDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, "-").slice(0, 16);
      const file = path.join(snapDir, (src.id || "src") + "-p" + (src.page || 1) + "-" + stamp + ".html");
      fs.writeFileSync(file, String(r.payload.html).slice(0, 512 * 1024), "utf8");
      const names = fs.readdirSync(snapDir).sort();
      for (const n of names.slice(0, Math.max(0, names.length - 10)))
        try { fs.unlinkSync(path.join(snapDir, n)); } catch (x){}
      log("  вёрстка не распознана — сохранил слепок страницы: " + file + " (пришлите его — починю разбор)", "warn");
    } catch (e){}
  }

  // фоновая вкладка обхода в живом браузере сессии (свой) или в браузере
  // поиска (системный): вкладка берётся из пула свободных, открывается при
  // нехватке. Создание вкладок сериализовано цепочкой: при параллельном
  // обходе несколько источников зовут openTab одновременно — создание
  // вкладок не должно спорить между собой
  let openTabChain = Promise.resolve();
  function openTab(b){
    const run = openTabChain.then(() => openTabOne(b));
    openTabChain = run.catch(() => {});
    return run;
  }
  async function openTabOne(b){
    // окно приложения открыто: обход — фоновыми вкладками ТОГО ЖЕ окна. Окно
    // приложения — обычное (не --app: у того нет панели вкладок, и Chrome
    // заводил под новую вкладку отдельное окно — «второй хром» живого теста
    // 3.16). Вкладка открывается фоном в окно приложения и не всплывает
    const hidden = !!(H.browser && H.browser.embedded && appWindow);
    const create = hidden ? { url: "about:blank", background: true } : { url: "about:blank" };
    const targetId = (await b.cdp.send("Target.createTarget", create, null, 15000)).targetId;
    const sessionId = (await b.cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true }, null, 15000)).sessionId;
    await b.cdp.send("Page.enable", {}, sessionId);
    await b.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: H.inject }, sessionId);
    return { targetId: targetId, sessionId: sessionId, windowId: 0 };
  }
  // вкладка самого приложения (страница по адресу помощника) — чтобы после
  // показанной человеку проверки вернуть окно приложению
  let appTabId = "";
  async function findAppTab(b){
    if (appTabId) return appTabId;
    try {
      const ts = (await b.cdp.send("Target.getTargets", {}, null, 5000)).targetInfos;
      for (const t of ts){
        if (t.type === "page" && (t.url || "").indexOf("http://127.0.0.1:") === 0){
          appTabId = t.targetId;
          break;
        }
      }
    } catch (e){}
    return appTabId;
  }
  // показать вкладку обхода человеку (антибот) и вернуть окно приложению:
  // вкладка обхода живёт в окне приложения — активация вкладки поднимает её
  // страницу на экран, после проверки активируется страница приложения
  async function showCrawlWindow(b, tab){
    if (!tab) return;
    try {
      await b.cdp.send("Target.activateTarget", { targetId: tab.targetId }, null, 5000);
    } catch (e){}
  }
  async function hideCrawlWindow(b, tab){
    try {
      const app = await findAppTab(b);
      if (app) await b.cdp.send("Target.activateTarget", { targetId: app }, null, 5000);
    } catch (e){}
  }

  // антибот: показать вкладку человеку и ждать проверки (до maxMs, по умолчанию
  // VERIFY_MS). pollFn возвращает готовые данные, как только страница их отдаёт —
  // она сама перезагрузится в выдачу после проверки. null — не дождались
  async function waitHuman(b, tab, job, pollFn, maxMs){
    const t0 = Date.now(), limit = maxMs || VERIFY_MS;
    await showCrawlWindow(b, tab);
    let out = null;
    while (Date.now() - t0 < limit && !job.cancelled && !b.dead){
      try { out = await pollFn(); if (out) break; } catch (e){}
      await sleep(1000);
    }
    await hideCrawlWindow(b, tab);
    return out;
  }

  // ---- проверка цен: страницы товаров (3.12) -----------------------------------
  // Цена в карточке обязана быть ценой той страницы, на которую карточка
  // ссылается. С выдачи помощник берёт только ссылки; сами цены читает на
  // страницах товаров — в отдельных фоновых вкладках, по несколько сразу,
  // не уходя со страницы выдачи (выдача не перезагружается и не теряется).
  // Каждый товар — отдельный отчёт: state:"product" (цена найдена) или
  // state:"checked" (страница открыта, цены не дала; block — почему).
  // Страница товара: навигация → опрос productCollect → лучший срез; заодно
  // причина «без цены» (антибот) и форма поиска магазина (для реестра)
  async function readProduct(b, tab, url, job){
    const t0 = Date.now(), cdp = b.cdp;
    let loadedAt = 0;
    cdp.once("Page.loadEventFired", tab.sessionId, VERIFY_PAGE_MS + 3000).then((p) => { if (p) loadedAt = Date.now(); });
    let nav;
    try { nav = await cdp.send("Page.navigate", { url: url }, tab.sessionId, 15000); }
    catch (e){ return { error: "навигация: " + e.message, ms: Date.now() - t0 }; }
    if (nav.errorText) return { error: "сеть: " + nav.errorText, ms: Date.now() - t0 };
    let best = null, since = 0, last = "";
    while (Date.now() - t0 < VERIFY_PAGE_MS && !job.cancelled && !b.dead){
      try {
        const r = await evalJson(cdp, tab.sessionId, PRODUCT_EXPR);
        // пока идёт переход, вкладка ещё показывает прошлый товар (tab.lastUrl) —
        // его срез не берём; иначе чужая цена попадёт в чужую карточку
        if (r.ok && r.p && String(r.url || "") !== tab.lastUrl && (r.p.price != null || r.p.title)){
          // название появляется раньше цены (страница дорисовывает) — берём срез с ценой
          if (!best || (r.p.price != null && best.price == null)){ best = r.p; best.pageUrl = r.url; }
          last = r.url;
          if (best.price != null) since = since || Date.now();
        }
      } catch (e){}
      if (since && Date.now() - since >= 500) break;          // цена есть — даём договориться вариантам
      // страницы магазинов рисуют цену на клиенте ещё несколько секунд после
      // загрузки (живой тест 3.16: цена на странице есть, помощник не дождался)
      if (loadedAt && Date.now() - loadedAt > 6000) break;    // загрузилась, цены нет — хватит
      await sleep(POLL_MS);
    }
    if (last) tab.lastUrl = last;
    const out = { prod: best, ms: Date.now() - t0 };
    if (job.cancelled || b.dead) return out;
    try {
      const j = await evalJson(cdp, tab.sessionId, PAGE_MARK_EXPR);
      if (j.ok){ out.why = j.why || ""; out.form = j.f || null; }
    } catch (e){}
    return out;
  }

  // отчёт о странице товара: цена — state:"product" (и запись в историю цен
  // и в кэш конвейера), без цены — state:"checked"; форма поиска магазина —
  // в реестр (один раз на магазин за поиск). r.fromCache — цена пришла из
  // кэша (не открывали), в отчёте честный verifiedAt (когда цену ВИДЕЛИ)
  function reportProduct(job, src, t, r){
    const p = r.prod || {};
    const url = p.pageUrl || t.url;
    const label = srcLabel(src);
    const ageMin = r.fromCache ? Math.max(0, Math.round((Date.now() - r.fromCache) / 60000)) : 0;
    const ageRu = ageMin >= 60 ? Math.round(ageMin / 60) + " ч" : ageMin + " мин";
    // страница переехала (редирект выдачи) — резолвнутый адрес тоже считаем
    // проверенным: другой источник с тем же товаром не откроет его снова (M6)
    if (url && url !== t.url) pageClaim(job, url);
    if (p.price != null && p.price > 0){
      log("  " + label + ": страница товара → «" + String(p.title || t.title || "").slice(0, 50) + "» — " +
          p.price + " " + (p.currency || "") + " (" + (p.via || "") + ", " +
          (r.fromCache ? "кэш, проверено " + ageRu + " назад" : (r.ms / 1000).toFixed(1) + " с") + ")" +
          (p.available === false ? " — НЕТ В НАЛИЧИИ" : ""));
      appendPrice(url, p.title || t.title || "", p.price, p.currency || "", src.id);
      if (!r.fromCache) pageCacheStore(url, p);   // из кэша ts не трогаем: возраст — правда о цене
      pushResult(job, src, { state: "product", of: t.url, url: url, title: p.title || t.title || "", price: p.price,
                             currency: p.currency || null, img: p.img || null, via: p.via || "",
                             available: p.available === false ? false : true,
                             verifiedAt: r.fromCache || Date.now(), ts: Date.now(), ms: r.ms });
      // ранняя остановка: подтверждённых цен достаточно, когда их дали хотя бы
      // три источника и не меньше шести штук — остальные источники не запускаем,
      // идущие проверки дозаканчивают текущую страницу и останавливаются
      job.priced = (job.priced || 0) + 1;
      job.pricedBySrc = job.pricedBySrc || {};
      job.pricedBySrc[src.id] = (job.pricedBySrc[src.id] || 0) + 1;
      if (!job.pricedEnough && Object.keys(job.pricedBySrc).length >= 3 && job.priced >= 6){
        job.pricedEnough = true;
        log("  подтверждённых цен достаточно (" + job.priced + " от " +
            Object.keys(job.pricedBySrc).length + " источников) — остальные источники не обхожу", "");
      }
    } else {
      log("  " + label + ": страница товара без цены" + (p.title ? " («" + String(p.title).slice(0, 40) + "»)" : "") +
          (r.error ? " — " + r.error : "") + (r.why ? " — " + r.why : ""), "warn");
      pushResult(job, src, { state: "checked", of: t.url, url: url, title: p.title || t.title || "",
                             block: r.why || r.error || "", ms: r.ms });
    }
    if (r.form && r.form.host){
      const host = registryLib().normHost(r.form.host);
      if (!job.learned[host]){ job.learned[host] = 1; learnStore(r.form, job.q, job.region); }
    }
  }

  // какие ссылки выдачи открыть за ценами: до VERIFY_PER_SOURCE ссылок на
  // источник, VERIFY_TABS вкладок одновременно, не дольше VERIFY_BUDGET_MS.
  // pool — вкладки проверки: живут весь поиск и закрываются в его конце.
  // sessionId — вкладка ВЫДАЧИ этого источника: при параллельном обходе у
  // каждого источника она своя, выбирать ссылки надо на его странице.
  // Когда подтверждённых цен уже достаточно (job.pricedEnough), проверка
  // останавливается — человек перестаёт искать, когда ответ найден
  // вкладки проверки цен — общий пул НА ПОИСК: при параллельном обходе
  // несколько источников проверяют цены одновременно, и вкладка выдаётся
  // работнику ИСКЛЮСИВНО (до VERIFY_TABS вкладок); освобождённая возвращается
  // в пул. Захват — по свободному списку; всё занято и лимит достигнут — ждём
  function takePoolTab(b, pool){
    return (async function(){
      const till = Date.now() + 10000;
      while (Date.now() < till){
        if (pool.free.length) return pool.free.pop();
        if (pool.tabs.length < VERIFY_TABS){
          const t = await openTab(b);
          pool.tabs.push(t);
          return t;
        }
        await sleep(100);
      }
      return null;   // всё занято — этот поток проверки сворачивается, ссылки доделают другие
    })();
  }
  function releasePoolTab(pool, tab){
    if (tab && pool.free.indexOf(tab) < 0) pool.free.push(tab);
  }
  // заявка на страницу товара (3.18, M6): false — уже проверили или проверяют
  // прямо сейчас. Ключ тот же, что у истории цен: адрес без меток. Адрес,
  // который не разобрался, не блокирует проверку (true без пометки).
  // job.pageClaims — набор адресов этого ПОИСКА (job.checked занят счётчиком)
  function pageClaim(job, url){
    const key = priceKey(url);
    if (!key) return true;
    if (job.pageClaims[key]) return false;
    job.pageClaims[key] = 1;
    return true;
  }
  async function verifyPrices(b, pool, src, payload, job){
    if (job.cancelled || b.dead || !payload || !Array.isArray(payload.items) || !payload.items.length) return;
    // какие ссылки открывать за ценами — решает та же функция моста, что и на
    // странице выдачи (3.18): от документа она не зависит, поэтому считаем на
    // стороне Node — так проверка работает и по выдаче из кэша, без вкладок
    let targets = [];
    try {
      const res = bridgeLib().pickProductTargets(payload.items, null, VERIFY_PER_SOURCE, job.q);
      targets = (res || []).map(function(t){
        return { url: String((t && t.url) || ""), title: String((t && t.title) || "") };
      }).filter(function(t){ return /^https?:/i.test(t.url); });
    } catch (e){ return; }
    if (!targets.length) return;
    const queue = targets.slice(), t0 = Date.now(), label = srcLabel(src);
    const worker = async function(){
      try {
        while (queue.length && !job.cancelled && !b.dead && !job.pricedEnough && Date.now() - t0 < VERIFY_BUDGET_MS){
          const t = queue.shift();
          // одна страница — одна проверка за поиск (3.18, M6): разные источники
          // показывают одни и те же ссылки маркетплейсов; цена с первой проверки
          // попадает во все карточки по адресу (страница сверяет сама), и второе
          // открытие той же страницы тратит бюджет проверки на уже известное
          if (!pageClaim(job, t.url)) continue;
          // отчёт страницы товара свеж в кэше конвейера (3.18, M1) — вкладку
          // не открываем; цена доедет с честным возрастом «проверено N назад»
          const cached = pageCacheGet(t.url);
          if (cached){
            reportProduct(job, src, t, { prod: Object.assign({}, cached.p, { pageUrl: cached.p.url || t.url }),
                                         ms: 0, fromCache: cached.ts });
            continue;
          }
          const tab = await takePoolTab(b, pool);
          if (!tab) return;
          try {
            const r = await readProduct(b, tab, t.url, job);
            // страница товара просит проверку: один раз за поиск показываем её
            // человеку и ждём — остальные вкладки проверки продолжают работать
            if (r.prod && r.prod.price == null && r.why && !job.humanWaited && H.browser && H.browser.embedded &&
                !job.cancelled && !b.dead){
              job.humanWaited = true;
              log("  " + label + ": страница товара просит проверку (" + r.why + ") — открыл вкладку, пройдите её", "warn");
              pushResult(job, src, { state: "verify", error: r.why + " — страница товара",
                                     of: t.url, url: r.prod.pageUrl || t.url, ms: r.ms });
              const again = await waitHuman(b, tab, job, async function(){
                try {
                  const x = await evalJson(b.cdp, tab.sessionId, PRODUCT_EXPR);
                  return (x.ok && x.p && x.p.price != null) ? x.p : null;
                } catch (e){ return null; }
              }, VERIFY_HUMAN_MS);
              if (again){ again.pageUrl = r.prod.pageUrl || again.url; r.prod = again; }
            }
            if (job.cancelled || b.dead) break;
            reportProduct(job, src, t, r);
          } finally {
            releasePoolTab(pool, tab);
          }
        }
      } catch (e){ /* вкладка не открылась — браузер закрылся; runJob это увидит */ }
    };
    await Promise.all(Array.from({ length: Math.min(VERIFY_TABS, queue.length) }, () => worker()));
  }

  // согласие cookies Google: с чистого профиля поиск уводит на consent.google.com
  // и выдачи нет, пока не нажмёшь кнопку. Кука SOCS ставится заранее на весь
  // браузер — согласие не спрашивают вовсе; автоклик ниже — вторая линия,
  // когда стена всё же показалась
  let consentDone = false;
  async function ensureGoogleConsent(b){
    if (consentDone) return;
    consentDone = true;
    try {
      await b.cdp.send("Storage.setCookies", { cookies: [
        { name: "SOCS", value: "CONSENT=YES+cb.20210328-17-p0.en+FX+419",
          domain: ".google.com", path: "/", secure: true, httpOnly: false, sameSite: "Lax" }
      ] }, null, 8000);
    } catch (e){ /* кука не поставилась — согласие примет автоклик */ }
  }
  // нажать «Принять все»/«Accept all» на показанной странице согласия и дождаться,
  // когда страница вернёт выдачу (payload с результатами) — null, если не вышло
  const CONSENT_CLICK =
    "(function(){try{" +
    "var all=Array.prototype.slice.call(document.querySelectorAll('button,input[type=submit],a[role=button]'));" +
    "var byExact=all.filter(function(x){return /^(принять все|принять всё|согласиться на все|accept all)$/i.test(String(x.textContent||'').trim()+' '+String(x.value||'').trim());})[0];" +
    "var byPart=all.filter(function(x){return /принять все|принять всё|accept all/i.test(String(x.textContent||'')+String(x.value||''));})[0];" +
    "var b=byExact||byPart;if(b){b.click();return JSON.stringify({ok:1});}" +
    "return JSON.stringify({ok:0,n:all.length});" +
    "}catch(e){return JSON.stringify({ok:0,error:String(e&&e.message||e)});}})()";
  async function acceptConsent(b, tab, job){
    let clicked = false;
    try {
      const r = await b.cdp.send("Runtime.evaluate",
        { expression: CONSENT_CLICK, returnByValue: true }, tab.sessionId, 8000);
      clicked = !!(r && r.result && r.result.value && String(r.result.value).indexOf('"ok":1') >= 0);
    } catch (e){}
    if (!clicked) return null;
    const t0 = Date.now();
    while (Date.now() - t0 < 12000 && !job.cancelled && !b.dead){
      try {
        const j = await evaluate(b.cdp, tab.sessionId);
        if (score(j.p) > 0) return j.p;
      } catch (e){}
      await sleep(700);
    }
    return null;
  }

  // капча на странице источника: свой Chrome показывает вкладку человеку и
  // ждёт — после проверки страница сама перезагрузится в выдачу (до VERIFY_MS);
  // без своего Chrome (безголовый обход) проверку некому пройти — честно
  // говорим причину, источник обходится своим ходом или кнопкой
  async function unblock(job, b, tab, src, r){
    if (!(H.browser && H.browser.embedded) || job.cancelled || b.dead)
      return { state: "err", ms: r.ms, error: r.error + " — выдайте выдачу руками (кнопкой в чипах) или пройдите проверку в браузере" };
    // согласие cookies (Google с чистого профиля): пробуем принять сами —
    // кликаем «Принять все»/«Accept all» и ждём возврата на выдачу. Человека
    // зовём, только если кнопки не нашлось или выдача не вернулась (живой тест
    // 3.14: Google стабильно уходил в согласие и приходил без результатов)
    if (/согласие cookies/i.test(String(r.error || ""))){
      const ok = await acceptConsent(b, tab, job);
      if (ok){
        log("  " + srcLabel(src) + ": согласие cookies принял сам — выдача вернулась (" + ok.items.length + " результатов)", "");
        return { state: "ok", payload: ok, url: src.url, items: ok.items.length, loaded: true,
                 ms: r.ms, note: "после автопринятия согласия" };
      }
      log("  " + srcLabel(src) + ": согласие cookies сам не принял — открыл вкладку, пройдите", "warn");
    }
    log("  " + srcLabel(src) + ": " + r.error +
        " — открыл вкладку, пройдите проверку (жду до " + Math.round(VERIFY_MS / 1000) + " с)", "warn");
    pushResult(job, src, { state: "verify", error: r.error, ms: r.ms });
    const t1 = Date.now();
    const payload = await waitHuman(b, tab, job, async function(){
      const j = await evaluate(b.cdp, tab.sessionId);
      return score(j.p) > 0 ? j.p : null;
    });
    return payload
      ? { state: "ok", payload: payload, url: src.url, items: payload.items.length, loaded: true,
          ms: r.ms + (Date.now() - t1), note: "после вашей проверки" }
      : { state: "err", ms: Date.now() - t1,
          error: r.error + " — проверка не пройдена за " + Math.round(VERIFY_MS / 1000) + " с" };
  }

  async function runJob(job){
    const t0 = Date.now();
    let b = null, restarts = 0;
    const pool = job.pool = { tabs: [], free: [] };   // вкладки проверки цен (до VERIFY_TABS)
    try {
      if (!H.browser) throw new Error("не найден браузер на Chromium — установите свой Chrome кнопкой на этой странице: обход идёт только в нём");
      if (H.warm){                       // идёт прогрев / открывается окно — дождёмся
        const w = H.warm;
        H.warm = null;
        await w;
      }
      // обновление реестра прервано этим поиском, а его браузер живёт на том
      // же профиле: два Chrome о профиль спорят (на Windows проигравший молча
      // умирает и обход падает) — поднимись он уже, забираем его вместе с
      // профилем; вкладки обновления закроет его уход. Своим Chrome (общая
      // сессия) вкладки не мешают — просто ищем дальше
      if (registryJob){
        const rb = registryJob.browser;
        if (!(rb && rb.session)){
          let take = rb && !rb.dead ? rb : null;
          if (!take){
            // браузер ещё поднимается (или обновление уже кончилось): недолго
            // ждём либо его, либо конца обновления
            const till = Date.now() + 15000;
            while (registryJob && !registryJob.browser && Date.now() < till)
              await new Promise((r) => { setTimeout(r, 100); });
            const rb2 = registryJob && registryJob.browser;
            if (rb2 && !rb2.session && !rb2.dead) take = rb2;
          }
          if (take){ take.adopted = true; b = job.browser = take; }
        }
      }
      if (!b){
        if (H.browser.embedded){
          // один свой Chrome на сессию: окно приложения живёт, обход — фоновыми
          // вкладками; между поисками ничего не перезапускается
          b = job.browser = await ensureApp();
        } else {
          // обход системным браузером — без всплывающих окон: браузер поднимается
          // невидимым и закрывается сам (окна «открылось-погасло» никому не нужны).
          // Ключ --headed показывает окна — для отладки
          b = job.browser = await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                                  profile: H.profileDir, headless: H.opts.headless !== false, log: log });
        }
      }
      H.browser.version = b.version.replace(/^[^0-9]*/, "") || H.browser.version;
      if (job.cancelled) throw new Error("отменено");
      // согласие cookies Google (кука SOCS) — заранее, до первого обхода
      await ensureGoogleConsent(b);
      // источники обходим ПАРАЛЛЕЛЬНО — как человек, открывший несколько вкладок
      // сразу (живой тест 3.14: обход строго по очереди занял четыре минуты).
      // SRC_PARALLEL вкладок обхода, у каждой свой источник; освободившаяся
      // вкладка переходит следующему. Порядок очереди сохраняется — как решил
      // планировщик: поисковики раньше площадок
      const tabs = job.tabs = [];   // все вкладки обхода — закроются в конце поиска
      const freeTabs = [];          // освободившиеся вкладки — переиспользуем
      const active = new Set();      // источники в полёте — строка прогресса
      let firstSrc = true;           // самопроверка webdriver на первом отчёте
      let firstStart = true;         // пауза — между источниками, не перед первым
      // пауза перед источником (кроме первого): с небольшой непостоянной
      // добавкой, чтобы параллельные вкладки не открывались по расписанию
      const startPacing = function(){
        const first = firstStart;
        firstStart = false;
        if (first || !H.opts.pause) return Promise.resolve();
        return (async function(){
          let ms = H.opts.pause + Math.floor(Math.random() * 600);
          while (ms > 0 && !job.cancelled){ await sleep(Math.min(200, ms)); ms -= 200; }
        })();
      };
      const takeTab = async function(){
        while (freeTabs.length){
          const t = freeTabs.pop();
          if (!t.bad) return t;   // вкладка с транзитным сбоем не переиспользуется
        }
        const t = await openTab(b);
        if (!tabs.some((x) => x.targetId === t.targetId)) tabs.push(t);
        return t;
      };
      async function crawlSource(src){
        await startPacing();
        let tab = null;
        const key = src.id === "shop" ? "shop:" + src.host : src.id;
        let r;
        try {
          // выдача свежа в кэше конвейера (3.18, M1): страницу не открываем —
          // повторный и уточнённый поиск не платит за одно и то же дважды.
          // Проверка цен по ссылкам выдачи всё равно идёт: страницы товаров
          // живут в кэше своим сроком и вкладки не занимают
          const cached = feedCacheGet(src);
          if (cached){
            active.add(key);
            job.current = Array.from(active).join(",");
            r = Object.assign({}, cached.r, { loaded: true,
              cached: Math.max(0, Math.round((Date.now() - cached.ts) / 60000)) });
          } else {
            tab = await takeTab();
            active.add(key);
            job.current = Array.from(active).join(",");
            r = await visitSource(b, tab.sessionId, src, job);
          }
          // сбой источника при живом браузере — транзитный или настоящий —
          // по тексту не отличить (сокет мигнул, CDP не ответил, вкладка умерла
          // под нагрузкой, сеть отменила переход — или сайт правда недоступен).
          // Поэтому ЛЮБОЙ первый сбой — одна повторная попытка в очереди:
          // транзитный пройдёт, настоящий повторится и отчитается честно.
          // Вкладка при этом помечается плохой и не переиспользуется. Уход
          // браузера (флаг dead ставится замыканием сокета — чуть позже отказа,
          // даём установиться) — источник в очередь после перезапуска (или
          // честная ошибка в системном браузере, ниже)
          if (r.state === "err" && !/отменено/.test(r.error || "")){
            await sleep(300);
            if (b.dead) return { state: "err", error: r.error || "браузер закрылся", dead: true };
            if (!src.requeued && tab){
              src.requeued = 1;
              tab.bad = 1;   // вкладка с транзитным сбоем подозрительна — новая попытка откроет свежую
              return { state: "err", error: r.error, requeue: true };
            }
          }
          if (r.state === "blocked") r = await unblock(job, b, tab, src, r);
          if (r.state === "ok") feedCacheStore(src, r);   // живая выдача — в кэш (3.18, M1)
          log("  " + srcLabel(src) + ": " + describeResult(r));
          saveSnapshot(job, src, r);
          // самопроверка на первом источнике: поисковики не должны видеть
          // в помощнике автоматику
          if (firstSrc && typeof r.webdriver === "boolean"){
            firstSrc = false;
            log(r.webdriver ? "браузер для сайтов выглядит как автоматизация (navigator.webdriver = true)" :
                              "браузер для сайтов выглядит как обычный (navigator.webdriver = false)", r.webdriver ? "warn" : "");
          }
          if (r.state === "err") r.error = r.error.slice(0, 200);
          pushResult(job, src, r);
          if (r.state === "ok" && !job.cancelled && !b.dead){
            // проверка цен: по ссылкам выдачи открываем страницы товаров (в
            // фоновых вкладках) и берём цены с самих страниц — карточка получает
            // цену той страницы, на которую ссылается. Выдача из кэша обходится
            // вовсе без вкладки выдачи (3.18): цели выбираются на стороне Node
            await verifyPrices(b, pool, src, r.payload, job);
            // вторая страница выдачи: на первой достаточно результатов — идём глубже
            if (src.page2 && r.items >= PAGE2_MIN_ITEMS && !job.cancelled && !b.dead){
              const two = Object.assign({}, src, { url: src.page2, page: 2, page2: "", retried: false });
              // вторая страница — в кэше конвейера наравне с первой (3.18)
              const c2 = feedCacheGet(two);
              let r2;
              if (c2){
                r2 = Object.assign({}, c2.r, { loaded: true,
                  cached: Math.max(0, Math.round((Date.now() - c2.ts) / 60000)) });
              } else {
                if (!tab) tab = await takeTab();   // вся первая страница была из кэша
                r2 = await visitSource(b, tab.sessionId, two, job);
              }
              if (r2.state === "blocked") r2 = await unblock(job, b, tab, two, r2);
              if (r2.state === "ok") feedCacheStore(two, r2);
              log("  " + srcLabel(two) + ": " + describeResult(r2));
              saveSnapshot(job, two, r2);
              if (r2.state === "err") r2.error = r2.error.slice(0, 200);
              pushResult(job, two, r2);
              if (r2.state === "ok" && !job.cancelled && !b.dead)
                await verifyPrices(b, pool, two, r2.payload, job);
            }
          }
        } catch (e){
          // исключение среди обхода (вкладка не открылась и т. п.): как и со
          // сбоем visitSource — живой браузер даёт одну повторную попытку,
          // умерший — источник в очередь после перезапуска; иначе — честная ошибка
          const msg = String(e && e.message || e);
          if (!/отменено/.test(msg)){
            await sleep(300);
            if (b.dead) return { state: "err", error: msg, dead: true };
            if (!src.requeued){
              src.requeued = 1;
              if (tab) tab.bad = 1;
              return { state: "err", error: msg, requeue: true };
            }
          }
          r = { state: "err", ms: 0, error: msg.slice(0, 200) };
          log("  " + srcLabel(src) + ": " + describeResult(r));
          pushResult(job, src, r);
          return r;
        } finally {
          active.delete(key);
          job.current = Array.from(active).join(",");
          if (tab && !job.cancelled && !b.dead && freeTabs.indexOf(tab) < 0) freeTabs.push(tab);
        }
        return r || { state: "err", error: "источник не обошёлся" };
      }
      const earlyStop = function(){ return job.pricedEnough && !job.noEarlyStop; };
      const queue = job.sources.slice();
      const failed = [];   // источники, на которых закрылся браузер, — заново после рестарта
      while (queue.length && !job.cancelled && !earlyStop()){
        const worker = async function(){
          while (queue.length && !job.cancelled && !b.dead && !earlyStop()){
            const src = queue.shift();
            const r = await crawlSource(src);
            if (r.dead) failed.push(src);
            else if (r.requeue) queue.push(src);   // транзитный сбой — одна попытка заново
          }
        };
        await Promise.all(Array.from({ length: Math.min(SRC_PARALLEL, queue.length) }, () => worker()));
        // сессия умерла (закрыли окно): свой Chrome перезапускается без головы,
        // не прошедшие источники — заново, не более двух рестартов за поиск;
        // системный — каждый не пройденный источник честно отчитывается ошибкой
        if (b.dead && !job.cancelled){
          if (H.browser.embedded && restarts < 2){
            restarts++;
            log("свой Chrome закрылся — перезапускаю без головы, дохожу источники", "warn");
            b = job.browser = await ensureApp();
            pool.tabs.length = 0;     // вкладки проверки умерли вместе с браузером
            pool.free.length = 0;
            freeTabs.length = 0;    // вкладки обхода — тоже
            tabs.length = 0;
            queue.push(...failed.splice(0));
          } else if (!job.cancelled){
            const rest = queue.splice(0).concat(failed.splice(0));
            for (const src of rest){
              const dead = { state: "err", ms: 0, error: "браузер закрылся" };
              log("  " + srcLabel(src) + ": " + describeResult(dead));
              pushResult(job, src, dead);
            }
            throw new Error("браузер закрылся во время поиска — нажмите «искать» ещё раз");
          }
        }
      }
      // ранняя остановка: подтверждённых цен достаточно — оставшиеся источники
      // не обошли, честно отчитываемся причиной (noEarlyStop отключает остановку)
      if (earlyStop())
        for (const src of queue.splice(0))
          pushResult(job, src, { state: "err", ms: 0, error: "не обошёл — подтверждённых цен уже достаточно" });
    } catch (e){
      job.error = String(e && e.message || e).slice(0, 300);
      log("поиск " + job.sid + ": остановлен — " + job.error, "warn");
    } finally {
      // сессию своего Chrome (окно) не трогаем: закрываем только вкладки
      // обхода и вкладки проверки; системный браузер закрываем целиком, как раньше
      if (b && !b.cdp.closed && b.session){
        const all = (job.tabs || []).map((t) => t.targetId)
          .concat(pool.tabs.filter(Boolean).map((t) => t.targetId));
        for (const id of all){ try { await b.cdp.send("Target.closeTarget", { targetId: id }, null, 2000); } catch (e){} }
      }
      if (b && !b.session) await b.close();
      job.browser = null; job.sessionId = ""; job.targetId = ""; job.current = "";
      pool.length = 0;
      failRest(job);
      job.running = false; job.finished = Date.now();
      recordHistory(job);   // запрос и ответы источников — в историю (между запусками)
      log("поиск " + job.sid + " завершён за " + ((Date.now() - t0) / 1000).toFixed(1) + " с: " + summarize(job));
    }
    return job;
  }

  function cancelJob(job, why){
    if (!job || job.cancelled) return;
    job.cancelled = true; job.why = why || "";
    // браузер закрываем сразу: страница текущего источника больше не нужна.
    // Сессию своего Chrome не трогаем — закрываем вкладку обхода и вкладки
    // проверки цен, окно живёт
    const b = job.browser;
    if (b){
      if (b.session){
        const ids = ((job.tabs || []).map((t) => t.targetId))
          .concat((job.pool && job.pool.tabs || []).filter(Boolean).map((t) => t.targetId));
        for (const id of ids){
          try { b.cdp.send("Target.closeTarget", { targetId: id }, null, 2000).catch(() => {}); } catch (e){}
        }
      } else killProc(b.proc);
    }
  }
  function startJob(body){
    sweep();
    const old = H.jobs.get(body.sid);
    if (old) return old;                        // тот же поиск прислали повторно — не перезапускаем
    // обновление реестра при запуске не должно задерживать поиск пользователя
    cancelRegistry();
    const job = { sid: body.sid, q: body.q, sources: body.sources, seq: 0, results: [], done: 0, failed: 0,
                  running: true, finished: 0, current: "", cancelled: false, why: "", error: "",
                  created: Date.now(), browser: null, sessionId: "", targetId: "", done_promise: null,
                  region: body.region || "", pool: [], learned: {}, humanWaited: false,
                  // pageClaims (3.18, M6): страницы товаров, которые уже проверили
                  // или проверяют в ЭТОМ поиске — одна страница, одна проверка
                  pageClaims: {},
                  // noEarlyStop — обойти все источники, даже когда подтверждённых
                  // цен уже достаточно (по умолчанию ранней остановки — нет)
                  noEarlyStop: !!body.noEarlyStop, priced: 0, pricedBySrc: null, pricedEnough: false };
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
             products: job.products || 0, checked: job.checked || 0,
             finished: !!job.finished, current: job.current,
             results: job.results.filter((r) => r.seq > (after || 0)) };
  }
  // ---- история поисков и статистика источников (самообучение) ----------------------
  // Живёт в папке данных между запусками: какие запросы искали и как отвечал
  // каждый источник (ok/err/капча). История — подсказки на странице, статистика —
  // перестановка капченных источников в конец очереди
  const HISTORY_FILE = path.join(opts.dataDir || dataDir(), "history.json");
  function loadHistory(){
    try {
      const h = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
      if (h && Array.isArray(h.q) && h.eng && typeof h.eng === "object") return h;
    } catch (e){}
    return { q: [], eng: {} };
  }
  function recordHistory(job){
    // сам поиск: запрос в историю (свежий — наверх, дубль текста — один)
    const h = loadHistory();
    const seen = {};
    h.q = [{ ts: Date.now(), text: String(job.q || "").slice(0, 200) }]
      .concat(h.q || [])
      .filter((x) => { if (!x || !x.text || seen[x.text]) return false; seen[x.text] = 1; return true; })
      .slice(0, 30);
    // источники: как ответили (verify = встретилась капча). Цены со страниц
    // товаров и витрины магазинов из реестра — не про поисковики
    for (const r of job.results){
      if (r.state === "product" || r.state === "checked" || r.id === "shop") continue;
      const e = h.eng[r.id] || (h.eng[r.id] = { ok: 0, err: 0, block: 0 });
      if (r.state === "ok") e.ok++;
      else if (r.state === "verify") e.block++;
      else e.err++;
    }
    try {
      try { fs.mkdirSync(path.dirname(HISTORY_FILE), { recursive: true }); } catch (e){}
      fs.writeFileSync(HISTORY_FILE, JSON.stringify(h));
    } catch (e){}
    return h;
  }
  // ---- реестр магазинов (3.12) ----------------------------------------------------
  // Поисковики показывают не все магазины. Помощник заходит на страницы
  // товаров и, найдя на них форму поиска, запоминает адрес поиска магазина
  // (bridge-lib detectSearchForm) — следующий поиск обходит этот магазин
  // напрямую, помимо выдачи. При запуске (раз в REFRESH_DAYS) реестр
  // обновляется: по последней теме поисков и региону помощник спрашивает
  // поисковики, кто продаёт, заходит на главные страницы новых магазинов и
  // ищет там форму поиска. В реестре только адреса магазинов, ничего личного
  const REGISTRY_FILE = path.join(opts.dataDir || dataDir(), "registry.json");
  const REFRESH_HOSTS = 12;            // сколько новых магазинов проверяем за одно обновление
  let registry = null, registryJob = null;
  function loadRegistry(){
    if (!registry){
      let text = "";
      try { text = fs.readFileSync(REGISTRY_FILE, "utf8"); } catch (e){}
      registry = registryLib().load(text);
    }
    return registry;
  }
  function saveJson(file, obj){
    try {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch (e){}
      fs.writeFileSync(file, JSON.stringify(obj));
    } catch (e){}
  }
  function saveRegistry(){ saveJson(REGISTRY_FILE, registry); }
  // находка со страницы товара: магазин с формой поиска → в реестр (категорию
  // магазин получает по запросу, при котором его встретили)
  function learnStore(form, q, region){
    try {
      const R = registryLib(), reg = loadRegistry();
      if (!form || !form.url || !R.isShopHost(form.host)) return false;
      if (region && reg.region !== region) reg.region = region;
      const plan = plannerPlan(q);
      const cat = plan && plan.entities && plan.entities.category ? [plan.entities.category] : [];
      const hit = R.learn(reg, { host: form.host, name: "", search: form.url, cats: cat, kind: "online", src: "search",
                                foundWith: String(q || "").slice(0, 80) }, Date.now());
      if (hit) saveRegistry();
      return !!hit;
    } catch (e){ return false; }
  }
  function registryView(){
    const reg = loadRegistry(), s = registryLib().summary(reg);
    return { total: s.total, builtin: s.builtin, discovered: s.discovered, updatedAt: s.updatedAt,
             refreshedAt: s.refreshedAt, refreshing: !!(registryJob && registryJob.running), region: reg.region || "" };
  }
  function registryFull(){
    const reg = loadRegistry(), R = registryLib();
    return Object.assign(registryView(), { stores: reg.stores.map((s) => ({ host: s.host, name: s.name || R.keyOf(s), search: s.search,
                                      cats: s.cats || [], kind: s.kind, src: s.src, region: s.region || "" })) });
  }
  // главная страница магазина: есть ли на ней форма поиска. Форма есть уже в
  // исходном html — ждать полной загрузки не нужно, но не дольше 10 с
  async function readForm(b, tab, url, job){
    const cdp = b.cdp;
    let loadedAt = 0;
    cdp.once("Page.loadEventFired", tab.sessionId, NAV_MS + 5000).then((p) => { if (p) loadedAt = Date.now(); });
    try { await cdp.send("Page.navigate", { url: url }, tab.sessionId, 20000); } catch (e){ return null; }
    const t0 = Date.now();
    while (Date.now() - t0 < 10000 && !loadedAt && !job.cancelled && !b.dead){
      try {
        const j = await evalJson(cdp, tab.sessionId, PAGE_MARK_EXPR);
        if (j.ok && j.f) return j.f;
      } catch (e){}
      await sleep(500);
    }
    if (job.cancelled || b.dead) return null;
    try {
      const j = await evalJson(cdp, tab.sessionId, PAGE_MARK_EXPR);
      return (j.ok && j.f) ? j.f : null;
    } catch (e){ return null; }
  }
  function cancelRegistry(){
    // только флаг: браузер обновления не убиваем — поиск заберёт его себе
    // (runJob), а вкладки обновления закроет его собственный уход
    if (registryJob) registryJob.cancelled = true;
  }
  // обновление реестра при запуске: по последней теме поисков пользователя
  // (плюс регион) поисковики показывают, кто продаёт; новые магазины помощник
  // заносит в реестр, найдя форму поиска на их главной странице. Поиск
  // пользователя прерывает обновление — ждать он никого не заставляет
  function refreshRegistry(){
    const R = registryLib();
    if (registryJob || !H.browser || !opts.registryRefresh) return Promise.resolve();
    // пользовательский поиск главнее: если он уже идёт, обновление не поднимает
    // свой браузер рядом с его (два Chrome на одном профиле не уживаются) —
    // попробуем при следующем запуске
    if (H.current && H.current.running) return Promise.resolve();
    const reg = loadRegistry();
    if (!R.stale(reg)) return Promise.resolve();
    // время отметили сразу: неудачная попытка не повторяется при каждом запуске
    reg.refreshedAt = Date.now();
    saveRegistry();
    const last = (loadHistory().q || [])[0];
    const plan = last ? plannerPlan(last.text) : null;
    const theme = (plan && plan.intent === "buy" && plan.queries && plan.queries.market ? plan.queries.market :
                   (last && last.text ? last.text : "купить смартфон"));
    const query = String(theme + " купить" + (reg.region ? " " + reg.region : "")).replace(/\s+/g, " ").trim().slice(0, 200);
    const job = registryJob = { sid: "registry", q: query, sources: [], seq: 0, results: [], done: 0, failed: 0, running: true,
                                finished: 0, current: "", cancelled: false, error: "", created: Date.now(), browser: null,
                                humanWaited: true, learned: {} };
    job.done = refreshRegistryRun(job, reg, R).catch(() => {});
    return job.done;
  }
  async function refreshRegistryRun(job, reg, R){
    const query = job.q;
    const t0 = Date.now();
    log("реестр магазинов: обновляю при запуске — «" + query + "»" + (reg.region ? ", регион: " + reg.region : ""));
    let b = null;
    const pool = [];
    try {
      if (H.warm){ const w = H.warm; H.warm = null; await w; }
      // за это время мог прийти поиск пользователя: его браузер уже на профиле
      // или вот-вот будет — обновление уступает и второго Chrome не поднимает
      // (браузер обновления поиск заберёт себе сам); попробуем при следующем
      // запуске
      if (H.current && H.current.running){
        log("реестр магазинов: идёт поиск пользователя — обновление отложено до следующего запуска", "warn");
        return;
      }
      b = H.browser.embedded ? await ensureApp()
        : await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                profile: H.profileDir, headless: H.opts.headless !== false, log: log });
      job.browser = b;
      const tab = await openTab(b);
      pool.push(tab);
      const C = coreLib(), FB2 = bridge(), found = {};
      for (const id of ["yandex", "bing"]){
        if (job.cancelled) break;
        const r = await visitSource(b, tab.sessionId, { id: id, url: C.buildEngineUrl(id, query), page: 1 }, job);
        if (r.state !== "ok" || !r.payload) continue;
        (r.payload.items || []).forEach((it) => {
          const host = R.normHost(FB2.hostOf(it.url));
          if (host && R.isShopHost(host)) found[host] = (found[host] || 0) + 1;
        });
      }
      // свежие магазины: чей хост ещё не в реестре — на главную за формой поиска
      const known = {};
      reg.stores.forEach((s) => { known[R.keyOf(s)] = 1; });
      const fresh = Object.keys(found).filter((h) => !known[h]).sort((x, y) => found[y] - found[x]).slice(0, REFRESH_HOSTS);
      log("реестр магазинов: поисковики показали " + Object.keys(found).length + " магазинов, новых — " + fresh.length);
      let next = 0, added = 0;
      const look = async function(){
        while (next < fresh.length && !job.cancelled && !b.dead){
          const host = fresh[next++];
          const t2 = await openTab(b);
          pool.push(t2);
          const form = await readForm(b, t2, "https://" + host + "/", job);
          if (form && R.normHost(form.host) === host && learnStore(form, query, reg.region)) added++;
        }
      };
      await Promise.all([look(), look()]);
      log("реестр магазинов: добавлено магазинов — " + added + (job.cancelled ? " (обновление прервано поиском)" : ""));
    } catch (e){
      log("реестр магазинов: обновить не вышло (" + String(e && e.message || e).slice(0, 120) + ") — попробую через неделю", "warn");
    } finally {
      if (b && !b.cdp.closed){
        for (const t of pool){ try { await b.cdp.send("Target.closeTarget", { targetId: t.targetId }, null, 2000); } catch (e){} }
      }
      if (b && !b.session && !b.adopted){ try { await b.close(); } catch (e){} }
      job.running = false; job.finished = Date.now();
      registryJob = null;
      log("реестр магазинов: всего " + reg.stores.length + " магазинов (" + ((Date.now() - t0) / 1000).toFixed(1) + " с)");
    }
  }

  // ---- история цен (3.12) ----------------------------------------------------------
  // Каждая цена, прочитанная на странице товара, запоминается с датой: при
  // следующих поисках того же товара (тот же адрес) страница строит график
  // изменения. Дополнение — снимки той же страницы в Internet Archive за
  // прошлые месяцы; архив спрашивается один раз и кэшируется
  const PRICES_FILE = path.join(opts.dataDir || dataDir(), "prices.json");
  const ARCHIVE_FILE = path.join(opts.dataDir || dataDir(), "archive.json");
  // ---- кэш конвейера (3.18, M1): память поиска рядом с историей цен --------
  // Повторный и уточнённый поиск не должен платить за то, что уже видел:
  // выдача источника по паре «источник + адрес запроса» живёт FEED_CACHE_MS
  // (поправка опечатки и смена бюджета — секунды, дорожная карта: 15–30 минут),
  // отчёт страницы товара — PAGE_CACHE_MS (сутки; возраст цены честно виден в
  // пометке «проверено N назад»). Ключ страниц — тот же, что у истории цен:
  // хост и путь без меток. Фоновой проверки устаревшего в 3.18 нет: то, что
  // старше срока, просто обходится заново как обычно
  const CACHE_FILE = path.join(opts.dataDir || dataDir(), "cache.json");
  const FEED_CACHE_MS = 20 * 60 * 1000;        // выдача: 20 минут
  const PAGE_CACHE_MS = 24 * 60 * 60 * 1000;   // отчёт страницы товара: сутки
  const FEED_KEEP = 80;                        // сколько выдач помним
  const PAGE_KEEP = 400;                       // и отчётов страниц
  // cache: false — обходить страницы всегда (тесты обхода так и делают:
  // кэш проверяется своим помощником ниже); у пользователя кэш включён
  const CACHE_ON = opts.cache !== false;
  let cacheStore = null;
  function loadCache(){
    if (!cacheStore){
      let j = null;
      try { j = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch (e){}
      cacheStore = { v: 1,
        feeds: (j && j.feeds && typeof j.feeds === "object") ? j.feeds : {},
        pages: (j && j.pages && typeof j.pages === "object") ? j.pages : {} };
      // просроченное вычищаем при первом чтении — файл не растёт бесконечно
      const now = Date.now();
      for (const k of Object.keys(cacheStore.feeds)){
        if (!cacheStore.feeds[k] || now - (cacheStore.feeds[k].ts || 0) > FEED_CACHE_MS) delete cacheStore.feeds[k];
      }
      for (const k of Object.keys(cacheStore.pages)){
        if (!cacheStore.pages[k] || now - (cacheStore.pages[k].ts || 0) > PAGE_CACHE_MS) delete cacheStore.pages[k];
      }
      saveJson(CACHE_FILE, cacheStore);
    }
    return cacheStore;
  }
  function saveCache(){ if (cacheStore) saveJson(CACHE_FILE, cacheStore); }
  // ключ выдачи: источник (магазин из реестра отличаем по хосту), страница и
  // адрес — адрес несёт текст запроса, поэтому уточнение даёт другой ключ
  function feedKey(src){
    return String(src.id || "") + (src.host ? "@" + src.host : "") + "|" + (src.page || 1) + "|" + String(src.url || "");
  }
  function feedCacheGet(src){
    if (!CACHE_ON) return null;
    const e = loadCache().feeds[feedKey(src)];
    if (!e || !e.r || Date.now() - (e.ts || 0) > FEED_CACHE_MS) return null;
    return e;
  }
  // в кэш — только живой успех с результатами: ошибка и «0 результатов» могут
  // быть капчей или нераспознанной вёрсткой, повторный поиск должен пройти их
  // сам, а не показывать пустоту из кэша. html из слепка убираем — он нужен
  // только при обходе, а в кэше раздувает файл
  function feedCacheStore(src, r){
    try {
      if (!CACHE_ON) return;
      if (r.state !== "ok" || !r.items || !r.payload) return;
      const p = Object.assign({}, r.payload, { html: "" });
      if (p.p && typeof p.p === "object") p.p = Object.assign({}, p.p, { html: "" });
      const c = loadCache();
      c.feeds[feedKey(src)] = { ts: Date.now(), r: { state: "ok", payload: p, url: r.url, items: r.items, ms: r.ms } };
      const keys = Object.keys(c.feeds);
      if (keys.length > FEED_KEEP){
        const ts = (k) => (c.feeds[k] && c.feeds[k].ts) || 0;
        keys.sort((x, y) => ts(x) - ts(y)).slice(0, keys.length - FEED_KEEP).forEach((k) => { delete c.feeds[k]; });
      }
      saveCache();
    } catch (e){}
  }
  function pageCacheGet(url){
    if (!CACHE_ON) return null;
    const e = loadCache().pages[priceKey(url)];
    if (!e || !e.p || Date.now() - (e.ts || 0) > PAGE_CACHE_MS) return null;
    return e;
  }
  // отчёт страницы товара: цена со страницы, название, наличие (3.18, M3) и
  // откуда цена. Без цены страницы в кэш не идут: там нечего переиспользовать
  function pageCacheStore(url, p){
    try {
      if (!CACHE_ON) return;
      const key = priceKey(url);
      if (!key || !(p && p.price > 0)) return;
      const c = loadCache();
      c.pages[key] = { ts: Date.now(), p: {
        url: String(p.pageUrl || url).slice(0, 2000),
        title: String(p.title || "").slice(0, 300), price: p.price,
        currency: String(p.currency || "").slice(0, 8),
        img: String(p.img || "").slice(0, 1000),
        via: String(p.via || "").slice(0, 20),
        available: p.available === false ? false : true
      } };
      const keys = Object.keys(c.pages);
      if (keys.length > PAGE_KEEP){
        const ts = (k) => (c.pages[k] && c.pages[k].ts) || 0;
        keys.sort((x, y) => ts(x) - ts(y)).slice(0, keys.length - PAGE_KEEP).forEach((k) => { delete c.pages[k]; });
      }
      saveCache();
    } catch (e){}
  }
  const ARCHIVE_BASE = "https://web.archive.org";
  const ARCHIVE_MS = 20000;            // предельное время одного ответа архива
  const ARCHIVE_LIMIT = 24;            // снимков: по одному за месяц, до двух лет
  const ARCHIVE_TTL_MS = 7 * 86400000;
  const ARCHIVE_RETRY_MS = 12 * 3600000;
  // ---- курсы валют (3.19, M5): пересчёт чужих валют в рубли --------------------
  // Статичная таблица (дорожная карта): обновляем раз в неделю вместе с реестром,
  // ЦБ РФ отдаёт JSON без ключа; вшитый запас — когда сети нет, честно помечен
  // «оценка». Сами цены страниц помощник не трогает: пересчёт — дело страницы
  const RATES_FILE = path.join(opts.dataDir || dataDir(), "rates.json");
  const RATES_TTL_MS = 7 * 24 * 3600 * 1000;
  const RATES_FALLBACK = { USD: 80, EUR: 93, KZT: 0.17, UAH: 1.9, BYN: 24.5, GBP: 101, CNY: 11 };
  let ratesCache = null;
  function loadRates(){
    if (ratesCache !== null) return ratesCache;
    let j = null;
    try { j = JSON.parse(fs.readFileSync(RATES_FILE, "utf8")); } catch (e){}
    ratesCache = (j && j.rates && typeof j.rates === "object") ? j : false;
    return ratesCache;
  }
  function ratesView(){
    const c = loadRates();
    const live = !!(c && Date.now() - (c.ts || 0) < RATES_TTL_MS * 2);
    return { base: "RUB", at: (live && c && c.ts) || 0, fresh: live,
             rates: (live && c && c.rates) || RATES_FALLBACK };
  }
  async function refreshRates(){
    const c = loadRates();
    if (c && Date.now() - (c.ts || 0) < RATES_TTL_MS) return;    // раз в неделю
    try {
      // адрес можно подменить (opts.ratesUrl) — только для тестов, как archiveBase
      const txt = await fetchText(opts.ratesUrl || "https://www.cbr-xml-daily.ru/daily_json.js", 12000);
      const v = (JSON.parse(txt) || {}).Valute || {};
      const rates = {};
      Object.keys(v).forEach(function(k){
        const rate = parseFloat(v[k] && v[k].Value);
        if (isFinite(rate) && rate > 0) rates[k] = Math.round(rate * 10000) / 10000;
      });
      if (rates.USD && rates.EUR){
        ratesCache = { ts: Date.now(), rates: rates };
        saveJson(RATES_FILE, ratesCache);
        log("курсы валют обновлены (ЦБ РФ): $ = " + rates.USD + " ₽, € = " + rates.EUR + " ₽");
      }
    } catch (e){
      log("курсы валют не обновились (" + e.message + ") — считаю вшитой таблицей", "warn");
    }
  }

  const PRICE_KEEP = 40;               // сколько цен помним на один товар
  const PRICE_URLS = 4000;             // и на сколько товаров
  let prices = null, archive = null;
  const archiveJobs = {};
  function priceKey(url){
    // тот же ключ, что у страницы (bridge-lib urlKey в «свободном» режиме):
    // хост без «www.» и путь без косой черты в конце, без параметров-меток.
    // В пустом контексте vm нет глобали URL — считаем здесь, на стороне Node
    try {
      const u = new URL(String(url || ""));
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      return u.hostname.toLowerCase().replace(/^www\./, "") + u.pathname.replace(/\/+$/, "");
    } catch (e){ return ""; }
  }
  function loadPrices(){
    if (!prices){
      let j = null;
      try { j = JSON.parse(fs.readFileSync(PRICES_FILE, "utf8")); } catch (e){}
      prices = (j && j.items && typeof j.items === "object") ? { v: 1, items: j.items } : { v: 1, items: {} };
    }
    return prices;
  }
  function loadArchive(){
    if (!archive){
      let j = null;
      try { j = JSON.parse(fs.readFileSync(ARCHIVE_FILE, "utf8")); } catch (e){}
      archive = (j && j.items && typeof j.items === "object") ? { v: 1, items: j.items } : { v: 1, items: {} };
    }
    return archive;
  }
  // цена со страницы товара → в историю (ключ — хост и путь адреса, без меток)
  function appendPrice(url, title, price, currency, srcId){
    try {
      const key = priceKey(url);
      if (!key || !(price > 0)) return;
      const h = loadPrices(), list = h.items[key] || (h.items[key] = []);
      const now = Date.now(), last = list[list.length - 1];
      if (last && last.price === price && now - last.ts < 10 * 60 * 1000) return;   // тот же поиск — без дублей
      list.push({ ts: now, price: price, cur: String(currency || "").slice(0, 8),
                  title: String(title || "").slice(0, 160), src: String(srcId || "").slice(0, 20) });
      if (list.length > PRICE_KEEP) list.splice(0, list.length - PRICE_KEEP);
      const keys = Object.keys(h.items);
      if (keys.length > PRICE_URLS){
        // переполнение: уступают товары, которые давно не встречались
        const lastTs = (k) => { const l = h.items[k]; return l && l.length ? l[l.length - 1].ts : 0; };
        keys.sort((x, y) => lastTs(x) - lastTs(y)).slice(0, keys.length - PRICE_URLS).forEach((k) => { delete h.items[k]; });
      }
      saveJson(PRICES_FILE, h);
    } catch (e){}
  }
  async function fetchText(url, ms){
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: "follow",
                                 headers: { "User-Agent": "you.market-helper/" + (B.version || "dev"), "Accept": "application/json,text/html" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return r.text();
  }
  // снимки страницы за прошлые месяцы: архив отдаёт список (CDX) — по одному
  // снимку в месяц; каждый снимок открывается как исходная страница (id_) и
  // разбирается той же разметкой JSON-LD / OG, что и живая страница товара
  async function fetchArchive(key, url){
    const ctl = new AbortController();
    archiveJobs[key] = ctl;
    const points = [];
    let state = "ready", error = "";
    const base = String(opts.archiveBase || ARCHIVE_BASE).replace(/\/+$/, "");
    try {
      const from = new Date(Date.now() - ARCHIVE_LIMIT * 30.5 * 86400000).toISOString().slice(0, 8);
      const list = base + "/cdx/search/cdx?url=" + encodeURIComponent(key) + "&matchType=prefix&output=json" +
                   "&from=" + from + "&filter=statuscode:200&fl=timestamp,original&collapse=timestamp:6&limit=" + ARCHIVE_LIMIT;
      const rows = JSON.parse(await fetchText(list, ARCHIVE_MS));
      for (const row of (Array.isArray(rows) ? rows.slice(1) : [])){
        if (ctl.signal.aborted) break;
        const ts = String(row && row[0] || ""), original = String(row && row[1] || "");
        if (!/^\d{14}$/.test(ts) || !/^https?:/i.test(original)) continue;
        // префиксный поиск ловит и соседей (/product/1 и /product/10): берём снимки только той же страницы
        if (priceKey(original) !== key) continue;
        const html = await fetchText(base + "/web/" + ts + "id_/" + original, ARCHIVE_MS);
        const off = coreLib().productHtmlToOffer(original, html, []);
        const price = off ? Number(off.price) : 0;
        if (price > 0)
          points.push({ ts: Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8)), price: price,
                        cur: String(off.currency || "").slice(0, 8) });
        await sleep(300);                 // архив не любит частых запросов
      }
      points.sort((a, b) => a.ts - b.ts);            // слева на графике — старые
    } catch (e){
      state = ctl.signal.aborted ? "pending" : "error";
      error = ctl.signal.aborted ? "" : String(e && e.message || e).slice(0, 160);
    }
    delete archiveJobs[key];
    if (state === "pending"){ delete loadArchive().items[key]; return; }   // помощник останавливался — спросим в другой раз
    const a = loadArchive();
    a.items[key] = { state: state, at: Date.now(), points: points, error: error };
    saveJson(ARCHIVE_FILE, a);
  }
  function startArchive(key, url){
    loadArchive().items[key] = { state: "pending", at: Date.now() };
    fetchArchive(key, url).catch(() => {});
  }
  function stopArchive(){
    for (const k of Object.keys(archiveJobs)) archiveJobs[k].abort();
  }
  // история одного товара: локальные цены (сразу) и архив (готовится в фоне;
  // страница переспросит, пока archiveState = "pending")
  function historyView(url){
    const out = { url: String(url || "").slice(0, 4000), key: "", local: [], archive: [], archiveState: "none", error: "" };
    out.key = priceKey(out.url);
    if (!out.key){ out.error = "адрес товара не разбирается"; return out; }
    out.local = (loadPrices().items[out.key] || []).map((p) => ({ ts: p.ts, price: p.price, cur: p.cur }));
    const all = loadArchive(), a = all.items[out.key], now = Date.now();
    const again = function(){ delete all.items[out.key]; startArchive(out.key, out.url); out.archiveState = "pending"; };
    if (!a) again();
    else if (a.state === "pending") out.archiveState = (!archiveJobs[out.key] && now - a.at > 3 * 60 * 1000) ? (again(), "pending") : "pending";
    else if (a.state === "ready"){ if (now - a.at < ARCHIVE_TTL_MS){ out.archiveState = "ready"; out.archive = a.points || []; } else again(); }
    else if (now - a.at < ARCHIVE_RETRY_MS){ out.archiveState = "error"; out.error = a.error || "архив не ответил"; }
    else again();
    return out;
  }

  function ping(){
    const h = loadHistory();
    return { fsHelper: true, v: B.version, port: H.port, app: uiAvailable(),
             // что умеет этот помощник: страница включает то, что он поддерживает
             features: ["verify", "pages", "registry", "history"],
             // последние запросы (подсказки на странице) и статистика источников
             history: (h.q || []).slice(0, 8).map((x) => ({ ts: x.ts, text: x.text })),
             engines: h.eng || {},
             // реестр магазинов: сводка (весь список — в /registry)
             registry: registryView(),
             browser: H.browser ? { ok: true, name: H.browser.name, version: H.browser.version || null } :
                       { ok: false, error: "не найден браузер на Chromium — нажмите «установить Chrome» на этой странице: обход идёт только в собственном Chrome помощника" },
             // все найденные браузеры — приложение предлагает выбор, каким обходить;
             // embedded — свой Chrome (установлен в папку приложения), без него — системный
             browsers: H.browsers.map((b) => ({ name: b.name, path: b.path, version: b.version || null, embedded: !!b.embedded })),
             running: !!(H.current && H.current.running), update: H.update,
             // курсы для пересчёта в рубли (3.19, M5): fresh=false — вшитый
             // запас, страница помечает такой пересчёт «оценкой»
             rates: ratesView(),
             // свой Chrome: установлен (версия и папка) и ход установки (для
             // окна установки и настроек приложения)
             browserEnv: env ? { dir: env.dir, supported: !!env.status().platform } : null,
             browserInstall: browserDlView() };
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
      // реестр магазинов: страница берёт список, чтобы обойти магазины напрямую
      if (u.pathname === "/registry") return reply(200, registryFull());
      // история цен одного товара: локальные цены и снимки из архива (архив
      // готовится в фоне — страница переспрашивает, пока archiveState = pending)
      if (u.pathname === "/history") return reply(200, historyView(u.searchParams.get("url") || ""));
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
        // слишком большое тело: отвечаем, остальное просто вычитываем (не копим), чтобы
        // клиент получил ответ, а не обрыв соединения
        if (over) return;
        body += d;
        if (body.length > MAX_BODY){ over = true; body = ""; reply(413, { error: "тело запроса больше 64 КБ" }); req.resume(); }
      });
      req.on("error", () => {});
      req.on("end", async () => {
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
        if (u.pathname === "/geo"){
          // геолокация из окна приложения (разрешение спрашивает сама страница):
          // координаты → город. Город — в поле «регион»: магазины рядом и выдача
          // Авито по городу; отказ от геолокации ничего не ломает — город можно
          // вписать и руками
          const lat = parseFloat(j && j.lat), lon = parseFloat(j && j.lon);
          if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180)
            return reply(400, { error: "координаты не поняты" });
          const g = await geoCity(lat, lon);
          if (g.city) log("геолокация: город — " + g.city);
          return reply(g.error ? 502 : 200, g);
        }
        if (u.pathname === "/window"){
          // окно приложения во весь экран (живой тест 3.18 — «спрятать вкладки
          // обхода»): у Chrome нет невидимых вкладок в видимом окне, но во
          // весь экран исчезает полоса вкладок — фоновые вкладки обхода
          // невидимы целиком. Без state — переключаем текущее состояние
          const b = appAlive() ? appB : null;
          if (!b) return reply(503, { error: "окно приложения не открыто" });
          try {
            const tabId = await findAppTab(b);
            if (!tabId) return reply(404, { error: "страница приложения не найдена" });
            const cur = await b.cdp.send("Browser.getWindowForTarget", { targetId: tabId }, null, 5000);
            const curState = (cur.bounds && cur.bounds.windowState) || "normal";
            const want = (j && (j.state === "fullscreen" || j.state === "normal")) ? j.state :
                         (curState === "fullscreen" ? "normal" : "fullscreen");
            if (want !== curState)
              await b.cdp.send("Browser.setWindowBounds", { windowId: cur.windowId, bounds: { windowState: want } }, null, 5000);
            const after = await b.cdp.send("Browser.getWindowForTarget", { targetId: tabId }, null, 5000);
            return reply(200, { windowState: (after.bounds && after.bounds.windowState) || want });
          } catch (e){
            return reply(502, { error: "не удалось переключить окно: " + e.message });
          }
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
            // свой: сессия (окно приложения, если открыто) не трогается —
            // обход пойдёт вкладками того же браузера
            H.browser = { name: b.name, path: b.path, version: b.version, embedded: true };
            H.profileDir = appProfile;
            if (appB && !appWindow) closeApp();          // headless-сессия прежнего выбора больше не нужна
            H.log("браузер для поиска: свой Chrome" + (b.version ? " " + b.version : ""));
            return reply(200, { browser: { ok: true, name: b.name, version: b.version || null } });
          }
          H.browser = { name: b.name, path: b.path, version: browserVersion(b.path) };
          H.profileDir = profileDirOf(opts, b);   // профиль у каждого браузера свой
          if (appB && !appWindow) closeApp();     // headless-сессия своего Chrome больше не нужна
          H.warm = warmupBrowser(H);              // пустой профиль нового браузера — заранее и без окна
          H.log("браузер для поиска: " + b.name + " (" + b.path + ")");
          return reply(200, { browser: { ok: true, name: b.name, version: H.browser.version || null } });
        }
        if (u.pathname === "/browser/install"){
          // кнопка в настройках (или окно установки первого запуска): скачать
          // официальный Chrome в папку помощника. Отвечаем сразу, установка идёт
          // фоном — прогресс в /ping (browserInstall) и в журнале
          if (!env) return reply(400, { error: "свой Chrome здесь не поддерживается" });
          if (browserBusy) return reply(409, { error: "установка уже идёт", installing: browserDlView() });
          browserInstall();
          return reply(202, { installing: true });
        }
        if (u.pathname === "/browser/remove"){
          // кнопка в настройках: убрать свой Chrome из папки помощника и
          // вернуться к системному браузеру
          if (!env) return reply(400, { error: "свой Chrome здесь не поддерживается" });
          if (browserBusy) return reply(409, { error: "идёт установка — сначала дайте ей закончиться" });
          await closeApp();               // окно и сессию своего Chrome закрываем сами
          try { env.remove(); } catch (e){ return reply(500, { error: "не удалось удалить: " + e.message }); }
          const list = opts.noBrowser ? [] : browserCandidates(opts);
          H.browsers = list;
          if (H.browser && H.browser.embedded){
            H.browser = list.length ? { name: list[0].name, path: list[0].path, version: browserVersion(list[0].path) } : null;
            H.profileDir = H.browser ? profileDirOf(opts, list[0]) : path.join(opts.dataDir || dataDir(), "profile");
            if (H.browser) H.warm = warmupBrowser(H);
            log("свой Chrome удалён — обход вернулся на " + (H.browser ? H.browser.name : "системные браузеры, но ни одного не найдено"));
            if (!H.headless && !opts.noWindow && uiAvailable()){
              const o2 = openAppWindow("http://127.0.0.1:" + H.port + "/", H.log);   // окно — назад в системный браузер
              if (o2) H.ui.opened = true;
            }
          }
          return reply(200, { removed: true,
            browser: H.browser ? { ok: true, name: H.browser.name, version: H.browser.version || null }
                               : { ok: false, error: "не найден браузер на Chromium" } });
        }
        if (u.pathname === "/window/open"){
          // второй запуск помощника: поднять окно уже работающего приложения.
          // Без окна (headless, тесты) — просто подтверждаем, что живы
          if (opts.noWindow || opts.noBrowser || H.headless || !uiAvailable())
            return reply(200, { opened: false, running: true });
          if (H.browser && H.browser.embedded){
            startAppWindow();
            return reply(200, { opened: true });
          }
          const opened2 = openAppWindow("http://127.0.0.1:" + H.port + "/", H.log);
          if (opened2) H.ui.opened = true;
          return reply(200, { opened: !!opened2 });
        }
        return reply(404, { error: "нет такого адреса" });
      });
      return;
    }
    reply(405, { error: "метод не поддерживается" });
  });

  let updater = null;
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
    // курсы валют (3.19, M5): раз в неделю, в фоне — поиска не задерживают
    if (!opts.noRates) refreshRates().catch(() => {});
  }
  async function stop(){
    if (H.current && H.current.running) cancelJob(H.current, "помощник останавливается");
    cancelRegistry();
    stopArchive();
    if (updater){ clearInterval(updater); updater = null; }
    await H.chain.catch(() => {});
    if (registryJob && registryJob.running) await registryJob.done.catch(() => {});
    await closeApp();     // свой Chrome — наш: окно и сессию закрываем сами
    await new Promise((resolve) => { if (H.listening) server.close(() => resolve()); else resolve(); });
    H.listening = false;
  }
  return H;
}

// окно-сообщение об ошибке запуска: у собранного приложения консоли нет,
// фатальная ошибка обязана дойти до человека
function guiAlert(msg){
  if (process.platform !== "win32") return;
  try {
    spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
      "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(" +
      JSON.stringify(String(msg).slice(0, 500)) + ", 'you.market') | Out-Null"],
      { timeout: 30000 });
  } catch (e){}
}

// слушает ли кто-то порт (быстрая проба соединения)
function portBusy(port, host){
  return new Promise((resolve) => {
    const s = net.connect({ port: port, host: host || "127.0.0.1" });
    s.setTimeout(1200);
    s.on("connect", () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
    s.on("timeout", () => { s.destroy(); resolve(false); });
  });
}
async function getJson(port, p){
  try {
    const r = await fetch("http://127.0.0.1:" + port + p, { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch (e){ return null; }
}

// координаты → город и страна (страница приложения спросила разрешение
// геолокации и прислала координаты). Nominatim/OpenStreetMap — без ключа, один
// запрос на запуск; ответ помним в папке данных (округляем до ~1 км — город
// не меняется от запуска к запуску, и запрос уходит только при переезде).
// Страна решает, какие площадки релевантны: Amazon не работает в России —
// запросы Google для пользователя из РФ ведут на Ozon, а не на Amazon
async function geoCity(lat, lon){
  const key = lat.toFixed(2) + "," + lon.toFixed(2);
  const file = path.join(dataDir(), "geo.json");
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch (e){}
  if (cache.key === key && cache.city) return { city: cache.city, country: cache.country || "" };
  try {
    const r = await fetch("https://nominatim.openstreetmap.org/reverse?lat=" + lat + "&lon=" + lon +
                          "&format=jsonv2&accept-language=ru&zoom=12",
                          { headers: { "User-Agent": "you.market-helper/" + version },
                            signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error("Nominatim ответил " + r.status);
    const j = await r.json();
    const a = (j && j.address) || {};
    const city = [a.city, a.town, a.village, a.city_district, a.state]
      .map(function(x){ return String(x || "").trim(); }).filter(Boolean)[0] || "";
    if (!city) return { error: "город по координатам не найден" };
    const country = String(a.country_code || "").toUpperCase().slice(0, 2);
    try { fs.writeFileSync(file, JSON.stringify({ key: key, city: city, country: country, at: Date.now() }, null, 2), "utf8"); } catch (e){}
    return { city: city, country: country };
  } catch (e){
    return { error: "не удалось узнать город: " + e.message };
  }
}
async function postJson(port, p, body){
  try {
    await fetch("http://127.0.0.1:" + port + p, { method: "POST",
      headers: { "Content-Type": "application/json", "Origin": "http://127.0.0.1:" + port }, body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(4000) });
  } catch (e){}
}

// порт перед стартом сервера: занят нашим помощником — просим его показать
// окно и тихо выходим (второй запуск = «покажи приложение», а не молчаливая
// смерть из-за занятого порта); занят чужим — берём следующий свободный
async function claimPort(opts){
  for (let p = opts.port; p <= opts.port + 5; p++){
    if (!await portBusy(p, opts.host)){
      if (p !== opts.port) console.log("порт " + opts.port + " занят чужим процессом — работаю на " + p);
      opts.port = p;
      return;
    }
    const j = await getJson(p, "/ping");
    if (j && j.fsHelper){
      await postJson(p, "/window/open", {});
      console.log("помощник уже запущен — попросил его открыть окно приложения");
      process.exit(0);
    }
  }
  throw new Error("порты " + opts.port + "–" + (opts.port + 5) + " заняты чужими процессами");
}

async function main(){
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); }
  catch (e){ console.error("✗ " + e.message); guiAlert(String(e.message)); process.exit(2); }
  if (opts.version){ console.log(BUILD_INFO.version || "разработка (номер версии не задан)"); return; }
  if (opts.help){ console.log(HELP); return; }
  const H = createHelper(opts);
  try { await claimPort(opts); await H.start(); }
  catch (e){
    const msg = "не удалось слушать " + opts.host + ":" + opts.port + " — " + e.message;
    H.log(msg, "warn");
    console.error("✗ " + msg);
    guiAlert("Помощник you.market не запустился: " + msg);
    process.exit(1);
  }
  H.log("помощник you.market " + (BUILD_INFO.version || "dev") + " слушает http://" + opts.host + ":" + H.port +
        (uiAvailable() ? " — страница приложения работает по этому адресу, поиск идёт с этого устройства" :
                        " — оставь это окно открытым (можно свернуть) и нажми «искать» на странице"));
  if (H.browser) H.log("браузер: " + H.browser.name + (H.browser.version ? " " + H.browser.version : "") +
                       (H.browser.embedded ? " — свой: окно приложения и обход вкладками того же окна" :
                        (uiAvailable() ? " — поиск и окно приложения" : "")) +
                       " · профиль: " + H.profileDir);
  // прогрев первого запуска: создаём профиль обхода до первого «искать»,
  // чтобы поиск срабатывал и в первый раз — только вручную указанному
  // браузеру (--browser, отладка и тесты); собственный Chrome живёт сессией
  // (окно при старте или первый поиск) и в прогреве не нуждается
  if (!opts.noBrowser && H.browser && !H.browser.embedded) H.warm = warmupBrowser(H);
  // окно приложения: с этого момента жизненный цикл помощника — у окна.
  // Собственный Chrome сам и есть окно (живёт сессию и дышит сердцем);
  // его нет — окно с предложением установки открываем в браузере по
  // умолчанию: это просто страница, никакого обхода в ней не идёт
  let opened = false;
  if (!opts.noWindow && !opts.noBrowser && uiAvailable()){
    if (H.browser && H.browser.embedded && !H.headless){
      H.warm = H.startAppWindow();   // поиск подождёт, пока окно поднимется
    } else if (H.browser || opts.noUpdate || !H.browserInstallable || !H.browserInstallable()){
      // браузер есть (или установку не просили) — страница приложения, как раньше
      opened = openAppWindow("http://127.0.0.1:" + H.port + "/", H.log);
      if (opened) H.ui.opened = true;
      else H.log("не удалось открыть окно приложения сам — открой http://127.0.0.1:" + H.port + "/ в браузере", "warn");
    } else {
      // первый запуск без Chrome: окно установщика, установка идёт сама —
      // страница приложения откроется, когда браузер появится
      opened = openAppWindow("http://127.0.0.1:" + H.port + "/install.html", H.log);
      if (opened) H.ui.opened = true;
      else H.log("не удалось открыть окно установщика сам — открой http://127.0.0.1:" + H.port + "/install.html в браузере", "warn");
      H.log("первый запуск: ставлю свой Chrome для обхода — прогресс в окне установщика");
      H.browserInstall();
    }
  } else if (!H.browser && !opts.noBrowser && !opts.noUpdate && H.browserInstallable && H.browserInstallable()){
    // без окна (скрытый запуск): браузер всё равно нужен для поиска — ставим в фоне
    H.log("своего браузера нет — ставлю свой Chrome в фоне");
    H.browserInstall();
  }
  // реестр магазинов: обновление при запуске (раз в неделю, в фоне; окно
  // приложения уже поднимается — обновление дождётся его и не помешает поиску)
  H.opts.registryRefresh = !opts.noRegistry;
  H.refreshRegistry();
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
        (H.ui.opened && H.ui.seen && Date.now() - H.ui.last > UI_LOST_MS &&
         !(H.current && H.current.running) && !(H.installing && H.installing()))){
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
                   FEED_IDS: FEED_IDS, registryLib: registryLib, plannerLib: plannerLib,
                   VERIFY_TABS: VERIFY_TABS, VERIFY_PER_SOURCE: VERIFY_PER_SOURCE, PAGE2_MIN_ITEMS: PAGE2_MIN_ITEMS,
                   SOURCE_NAMES: SOURCE_NAMES, SITE_ORIGIN: SITE_ORIGIN, LATEST_URL: LATEST_URL, RELEASES_URL: RELEASES_URL,
                   LIB_FILES: LIB_FILES, UI_FILES: UI_FILES, uiAvailable: uiAvailable, uiFile: uiFile,
                   defaultBrowser: defaultBrowser, openAppWindow: openAppWindow, HELP: HELP,
                   createBrowserEnv: createBrowserEnv, probeBrowser: probeBrowser, downloadFile: downloadFile, unzipTo: unzipTo,
                   chromePlatform: chromePlatform, chromePackageUrl: chromePackageUrl, debDataTar: debDataTar,
                   sevenZipExe: sevenZipExe,
                   archiveCandidates: archiveCandidates, normalizeWinTree: normalizeWinTree, findChromeExe: findChromeExe,
                   CHROME_WIN_URL: CHROME_WIN_URL, CHROME_LINUX_URL: CHROME_LINUX_URL, BROWSER_DIR: BROWSER_DIR };
