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
//   • окружение своего Chrome: помощник скачивает официальный дистрибутив
//     Google Chrome (MSI/deb) с dl.google.com и распаковывает его в свою
//     папку данных — без установки в систему и прав администратора;
//     установка и обновление — вручную, кнопками в настройках приложения
//     (никакого автообновления), версия назначается текущей только после
//     приёмочного запуска;
//   • установленный свой Chrome — основной браузер: один экземпляр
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
const MAX_SOURCES = 16;
const JOBS_KEEP = 4;                 // сколько последних поисков помнит помощник
const JOB_TTL_MS = 10 * 60 * 1000;   // и как долго страницу ещё ждут отчёты
const START_MS = 20000;              // браузер должен открыть порт отладки
const NAV_MS = 20000;                // предельное время на один источник
const CLICK_MS = 15000;              // …и на одну страницу товара (кликовый проход)
const CLICKS_PER_SOURCE = 2;          // сколько ссылок выдачи кликаем за ценами
const VERIFY_MS = 120000;            // сколько ждать, пока пользователь пройдёт капчу
const AFTER_LOAD_MS = 5000;          // после загрузки ждём появления результатов
const STILL_MS = 1200;               // …но не дольше, чем страница стоит на месте без результатов
const SETTLE_MS = 600;               // результатов достаточно — даём договориться странице
const POLL_MS = 350;
const GOOD_ITEMS = 3;                // «достаточно» результатов у источника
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
              noUpdate: false, noWindow: false, version: false, help: false };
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
  "  --no-update                           не проверять обновление при старте",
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
// помощника (--app, без вкладок и адресной строки), а эта вкладка не нужна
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
  // установка: дистрибутив → распаковка → приёмочный запуск → атомарная замена.
  // Прежняя версия остаётся запасной (на случай обновления при живом окне —
  // папки работающего Chrome на Windows не удалить, prune оставит её на потом).
  // onPhase — «download | unpack | verify» для настроек приложения
  async function install(onProgress, onPhase, probe){
    if (!platform) throw new Error("для этой системы своего Chrome нет — остаются системные браузеры");
    const phase = function(p){ if (onPhase) onPhase(p); };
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
const COLLECT_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, url: location.href, wd: navigator.webdriver, " +
                     "p: window.FSBridge.buildPayload(window.FSBridge.collect()) }); } " +
                     "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";

// кликовый проход (3.11) — «как человек»: какие ссылки выдачи кликнуть за
// ценами (pickProductTargets), сам клик (clickByRealUrl) и цена со страницы
// товара (productCollect: JSON-LD / микро-разметка / OG / текст — стандарты)
const PICK_EXPR_PREFIX = "(function(){ try { return JSON.stringify({ ok: 1, t: window.FSBridge.pickProductTargets(";
const PICK_EXPR_SUFFIX = ", document, " + CLICKS_PER_SOURCE + ") }); } catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
const CLICK_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, clicked: window.FSBridge.clickByRealUrl(";
const CLICK_EXPR_SUFFIX = ", document) }); } catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
const PRODUCT_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, url: location.href, p: window.FSBridge.productCollect() }); } " +
                     "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
const BLOCK_EXPR = "(function(){ try { return JSON.stringify({ ok: 1, why: (window.FSCore && window.FSCore.detectBlock) ? " +
                   "(window.FSCore.detectBlock(document.documentElement.outerHTML) || \"\") : \"\" }); } " +
                   "catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";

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
function blockReason(html){
  const why = coreLib().detectBlock(html || "");
  return why ? why.split(" — ")[0] : null;   // «капча (антибот)» — без второй части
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
  // пустой отчёт с маркерами капчи — не «0 результатов», а честная причина:
  // свой Chrome покажет вкладку пользователю и продолжит после проверки
  if (!score(best)){
    const why = blockReason(best.html || "");
    if (why) return { state: "blocked", error: why, ms: ms, payload: best };
  }
  return { state: "ok", payload: best, url: bestUrl, items: best.items.length, ms: ms, loaded: !!loadedAt, webdriver: wd };
}

function describeResult(r){
  if (r.state === "ok") return r.items + " результатов за " + (r.ms / 1000).toFixed(1) + " с";
  if (r.state === "blocked") return "антибот (" + (r.error || "капча") + ")";
  if (r.state === "product") return "цена со страницы товара";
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
                         noUpdate: false, latestUrl: null,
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
  // живёт всю сессию (окно --app + обход фоновыми вкладками). Ручной выбор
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
    startAppWindow: startAppWindow
  };

  // ---- сессия своего Chrome (режим embedded) ---------------------------------
  // Один свой Chrome на всю сессию: окно --app открывается вместе с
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
        log("свой Chrome: окно приложения открыто — обход пойдёт вкладками того же браузера");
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
    if (r.state === "ok") job.done++;
    else if (r.state === "product") job.products = (job.products || 0) + 1;  // цена со страницы товара
    else if (r.state === "verify"){ /* просьба пройти проверку — событие, не отчёт */ }
    else job.failed++;
  }
  // пауза между источниками — с небольшой непостоянной добавкой, чтобы заходы
  // не шли строго по расписанию; отмена прерывает паузу
  async function pause(job){
    let ms = H.opts.pause + (H.opts.pause ? Math.floor(Math.random() * 600) : 0);
    while (ms > 0 && !job.cancelled){ await sleep(Math.min(200, ms)); ms -= 200; }
  }
  function summarize(job){
    let s = "отчётов " + job.done + ", ошибок " + job.failed + " из " + job.sources.length;
    if (job.products) s += ", цен с товаров " + job.products;
    return s;
  }

  // фоновая вкладка обхода в живом браузере сессии (свой) или в браузере
  // поиска (системный): одна вкладка на поиск, закрывается после
  async function openTab(b){
    // окно приложения открыто: обход — в ОТДЕЛЬНОМ окне, созданном в фоне (не
    // крадёт фокус у окна приложения) и сразу свёрнутом: пользователь видит
    // только анимацию «идёт поиск». При антиботе окно разворачивается
    // (waitHuman) и просит пройти проверку; после — сворачивается обратно.
    // Без окна (headless-фолбэк своего Chrome) прятать нечего — обычная вкладка
    const hidden = !!(H.browser && H.browser.embedded && appWindow);
    const create = hidden ? { url: "about:blank", newWindow: true, background: true }
                          : { url: "about:blank" };
    const targetId = (await b.cdp.send("Target.createTarget", create, null, 15000)).targetId;
    const sessionId = (await b.cdp.send("Target.attachToTarget", { targetId: targetId, flatten: true }, null, 15000)).sessionId;
    await b.cdp.send("Page.enable", {}, sessionId);
    await b.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: H.inject }, sessionId);
    let windowId = 0;
    if (hidden){
      try {
        const w = await b.cdp.send("Browser.getWindowForTarget", { targetId: targetId }, null, 5000);
        windowId = w.windowId || 0;
        if (windowId) await b.cdp.send("Browser.setWindowBounds",
          { windowId: windowId, bounds: { windowState: "minimized" } }, null, 5000);
      } catch (e){}   // сворачивание не удалось — окно просто останется фоновым
    }
    return { targetId: targetId, sessionId: sessionId, windowId: windowId };
  }
  // показать обходное окно (антибот — просим человека) и спрятать обратно
  async function showCrawlWindow(b, tab){
    if (!tab || !tab.windowId) return;
    try {
      await b.cdp.send("Browser.setWindowBounds",
        { windowId: tab.windowId, bounds: { windowState: "normal" } }, null, 5000);
      await b.cdp.send("Target.activateTarget", { targetId: tab.targetId }, null, 5000);
    } catch (e){}
  }
  async function hideCrawlWindow(b, tab){
    if (!tab || !tab.windowId) return;
    try {
      await b.cdp.send("Browser.setWindowBounds",
        { windowId: tab.windowId, bounds: { windowState: "minimized" } }, null, 5000);
    } catch (e){}
  }

  // антибот: показать вкладку человеку и ждать проверки (до VERIFY_MS).
  // pollFn возвращает готовые данные, как только страница их отдаёт — она
  // сама перезагрузится в выдачу после проверки. null — не дождались
  async function waitHuman(b, tab, job, pollFn){
    const t0 = Date.now();
    await showCrawlWindow(b, tab);
    let out = null;
    while (Date.now() - t0 < VERIFY_MS && !job.cancelled && !b.dead){
      try { out = await pollFn(); if (out) break; } catch (e){}
      await sleep(1000);
    }
    await hideCrawlWindow(b, tab);
    return out;
  }

  // маркер антибота на открытой странице (текст причины) — той же таблицей,
  // что и страница (FSCore.detectBlock внедрён в каждую вкладку)
  async function blockMark(b, sessionId){
    try {
      const j = await evalJson(b.cdp, sessionId, BLOCK_EXPR);
      return (j.ok && j.why) ? j.why : null;
    } catch (e){ return null; }
  }

  // кликовый проход (3.11) — «как человек»: на ЖИВОЙ странице выдачи выбираем
  // ссылки карточек товаров и КЛИКАЕМ по ним; на странице товара берём цену
  // (productCollect — стандарты JSON-LD / микро-разметка / OG / текст, вёрстку
  // не разбираем), затем «назад» к выдаче — к следующей ссылке. Каждый товар —
  // отдельный отчёт state:"product"; страница целиком не передаётся
  async function clickPass(b, tab, src, payload, job){
    if (job.cancelled || b.dead || !payload || !Array.isArray(payload.items) || !payload.items.length) return;
    let targets = [];
    try {
      const res = await evalJson(b.cdp, tab.sessionId,
        PICK_EXPR_PREFIX + JSON.stringify(payload.items) + PICK_EXPR_SUFFIX);
      if (res.ok) targets = (res.t || []).slice(0, CLICKS_PER_SOURCE);
    } catch (e){ return; }
    for (const t of targets){
      if (job.cancelled || b.dead) break;
      const t0 = Date.now();
      // настоящий клик по ссылке выдачи (в этой же вкладке, без новой).
      // Ответ evaluate может потеряться — переход убивает контекст вкладки,
      // и это норма: факт клика видим по смене адреса вкладки ниже
      let clickOk = false;
      try {
        const c = await evalJson(b.cdp, tab.sessionId, CLICK_EXPR + JSON.stringify(t.url) + CLICK_EXPR_SUFFIX);
        clickOk = !!(c && c.ok && c.clicked);
      } catch (e){
        clickOk = true;   // контекст умер — переход, скорее всего, начался
      }
      if (!clickOk) break;             // ссылки на странице нет — хватит
      // страница товара: ждём, когда вкладка УЙДЁТ с выдачи (клик перешёл),
      // и на странице появится товар (SPA дозарисовывается — опрашиваем)
      let prod = null, goneFromSerp = false;
      while (Date.now() - t0 < CLICK_MS && !job.cancelled && !b.dead){
        try {
          const r = await evalJson(b.cdp, tab.sessionId, PRODUCT_EXPR);
          if (r.ok && r.p){
            const gone = String(r.url || "").split("#")[0] !== String(src.url).split("#")[0];
            if (!gone){
              // ещё на выдаче: клик не перешёл (или переход только идёт) — ждём
              if (Date.now() - t0 > 5000) break;
            } else {
              goneFromSerp = true;
              if (r.p.price != null || r.p.title){ prod = r.p; break; }
            }
          }
        } catch (e){}   // контекст умирает при переходе — это сам переход, ждём
        await sleep(POLL_MS);
      }
      // страница не дала цену: если это антибот — просим человека и ждём
      if (!prod || prod.price == null){
        const why = await blockMark(b, tab.sessionId);
        if (why && H.browser && H.browser.embedded && !job.cancelled && !b.dead){
          log("  " + sourceName(src.id) + ": страница товара просит проверку (" + why + ") — открыл вкладку, пройдите её", "warn");
          pushResult(job, src.id, { state: "verify", error: why + " — страница товара", ms: Date.now() - t0 });
          prod = await waitHuman(b, tab, job, async function(){
            try {
              const r = await evalJson(b.cdp, tab.sessionId, PRODUCT_EXPR);
              return (r.ok && r.p && r.p.price != null) ? r.p : null;
            } catch (e){ return null; }
          });
        }
      }
      const ms = Date.now() - t0;
      if (prod && prod.price != null){
        log("  " + sourceName(src.id) + ": клик → «" + String(prod.title || "").slice(0, 50) +
            "» — " + prod.price + " " + (prod.currency || "") + " (" + (prod.via || "") + ", " + (ms / 1000).toFixed(1) + " с)");
        pushResult(job, src.id, { state: "product", url: prod.url || t.url, title: prod.title || t.title || "",
                                  price: prod.price, currency: prod.currency || null,
                                  img: prod.img || null, via: prod.via || "", ms: ms });
      } else {
        log("  " + sourceName(src.id) + ": страница товара без цены" +
            (prod && prod.title ? " («" + String(prod.title).slice(0, 40) + "»)" : "") + " — пропускаю", "warn");
      }
      // «назад» к выдаче: как человек, историей; не вышло — заново по адресу
      if (job.cancelled || b.dead) break;
      let back = false;
      try {
        const hist = await b.cdp.send("Page.getNavigationHistory", {}, tab.sessionId, 5000);
        const cur = hist.currentIndex, entries = hist.entries || [];
        for (let ei = cur - 1; ei >= 0; ei--){
          if (entries[ei] && String(entries[ei].url || "").split("#")[0] === String(src.url).split("#")[0]){
            await b.cdp.send("Page.navigateToHistoryEntry", { entryId: entries[ei].id }, tab.sessionId, 5000);
            back = true; break;
          }
        }
      } catch (e){}
      if (!back){
        try { await b.cdp.send("Page.navigate", { url: src.url }, tab.sessionId, 10000); back = true; } catch (e){}
      }
      if (!back) break;
      // дождаться, пока выдача снова на месте (bfcache отдаёт мгновенно)
      const tb = Date.now();
      while (Date.now() - tb < 8000 && !job.cancelled && !b.dead){
        try { const j = await evaluate(b.cdp, tab.sessionId); if (score(j.p) > 0) break; } catch (e){}
        await sleep(POLL_MS);
      }
    }
  }

  async function runJob(job){
    const t0 = Date.now();
    let b = null, targetId = null, restarts = 0;
    try {
      if (!H.browser) throw new Error("не найден браузер на Chromium — установите свой Chrome кнопкой на этой странице: обход идёт только в нём");
      if (H.warm){                       // идёт прогрев / открывается окно — дождёмся
        const w = H.warm;
        H.warm = null;
        await w;
      }
      if (H.browser.embedded){
        // один свой Chrome на сессию: окно --app живёт, обход — фоновыми
        // вкладками; между поисками ничего не перезапускается
        b = job.browser = await ensureApp();
      } else {
        // обход системным браузером — без всплывающих окон: браузер поднимается
        // невидимым и закрывается сам (окна «открылось-погасло» никому не нужны).
        // Ключ --headed показывает окна — для отладки
        b = job.browser = await launchBrowser({ path: H.browser.path, name: H.browser.name, args: H.opts.browserArgs,
                                                profile: H.profileDir, headless: H.opts.headless !== false, log: log });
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
        let r = await visitSource(b, tab.sessionId, src, job);
        // сессия умерла на источнике (закрыли окно): свой Chrome
        // перезапускается без головы, источник проходится заново — не более
        // двух рестартов за поиск; системный — поиск честно падает, как раньше
        if (b.dead && H.browser.embedded && !job.cancelled && restarts < 2){
          restarts++;
          log("  " + sourceName(src.id) + ": свой Chrome закрылся — перезапускаю без головы, дохожу источники", "warn");
          b = job.browser = await ensureApp();
          tab = await openTab(b);
          targetId = job.targetId = tab.targetId;
          job.sessionId = tab.sessionId;
          i--;       // источник, на котором закрылись, — заново
          continue;
        }
        // капча на выдаче: свой Chrome показывает вкладку человеку и ждёт —
        // после проверки страница сама перезагрузится в выдачу (до VERIFY_MS);
        // без своего Chrome (безголовый обход) проверку некому пройти — честно
        // говорим причину, источник обходится своим ходом или кнопкой
        if (r.state === "blocked"){
          if (H.browser && H.browser.embedded && !job.cancelled && !b.dead){
            log("  " + sourceName(src.id) + ": " + r.error +
                " — открыл вкладку, пройдите проверку (жду до " + Math.round(VERIFY_MS / 1000) + " с)", "warn");
            pushResult(job, src.id, { state: "verify", error: r.error, ms: r.ms });
            const t0 = Date.now();
            const payload = await waitHuman(b, tab, job, async function(){
              const j = await evaluate(b.cdp, tab.sessionId);
              return score(j.p) > 0 ? j.p : null;
            });
            r = payload
              ? { state: "ok", payload: payload, url: src.url, items: payload.items.length, loaded: true,
                  ms: r.ms + (Date.now() - t0), note: "после вашей проверки" }
              : { state: "err", ms: Date.now() - t0,
                  error: r.error + " — проверка не пройдена за " + Math.round(VERIFY_MS / 1000) + " с" };
          } else {
            r = { state: "err", ms: r.ms, error: r.error + " — выдайте выдачу руками (кнопкой в чипах) или пройдите проверку в браузере" };
          }
        }
        log("  " + sourceName(src.id) + ": " + describeResult(r) + (r.note ? " (" + r.note + ")" : ""));
        // самопроверка: поисковики не должны видеть в помощнике автоматику
        if (i === 0 && typeof r.webdriver === "boolean")
          log(r.webdriver ? "браузер для сайтов выглядит как автоматизация (navigator.webdriver = true)" :
                            "браузер для сайтов выглядит как обычный (navigator.webdriver = false)", r.webdriver ? "warn" : "");
        if (r.state === "err") r.error = r.error.slice(0, 200);
        pushResult(job, src.id, r);
        // кликовый проход: по ссылкам выдачи заходим на страницы товаров и
        // берём цены (JSON-LD/OG на месте) — как человек, теми же вкладками
        if (r.state === "ok" && !job.cancelled && !b.dead)
          await clickPass(b, tab, src, r.payload, job);
        // браузер закрыли снаружи (пользователь, система) — остальные источники не обойти
        if (b.dead) throw new Error("браузер закрылся во время поиска — нажмите «искать» ещё раз");
        if (i < job.sources.length - 1 && !job.cancelled) await pause(job);
      }
    } catch (e){
      job.error = String(e && e.message || e).slice(0, 300);
      log("поиск " + job.sid + ": остановлен — " + job.error, "warn");
    } finally {
      // сессию своего Chrome (окно) не трогаем: закрываем только вкладку
      // обхода; системный браузер закрываем целиком, как раньше
      if (targetId && b && !b.cdp.closed && b.session){
        try { await b.cdp.send("Target.closeTarget", { targetId: targetId }, null, 2000); } catch (e){}
      }
      if (b && !b.session) await b.close();
      job.browser = null; job.sessionId = ""; job.targetId = ""; job.current = "";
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
    // Сессию своего Chrome не трогаем — закрываем вкладку обхода, окно живёт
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
             products: job.products || 0,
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
    // источники: как ответили (verify = встретилась капча)
    for (const r of job.results){
      if (r.state === "product") continue;                 // цены — не про источник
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
  function ping(){
    const h = loadHistory();
    return { fsHelper: true, v: B.version, port: H.port, app: uiAvailable(),
             // последние запросы (подсказки на странице) и статистика источников
             history: (h.q || []).slice(0, 8).map((x) => ({ ts: x.ts, text: x.text })),
             engines: h.eng || {},
             browser: H.browser ? { ok: true, name: H.browser.name, version: H.browser.version || null } :
                       { ok: false, error: "не найден браузер на Chromium — нажмите «установить Chrome» на этой странице: обход идёт только в собственном Chrome помощника" },
             // все найденные браузеры — приложение предлагает выбор, каким обходить;
             // embedded — свой Chrome (установлен в папку приложения), без него — системный
             browsers: H.browsers.map((b) => ({ name: b.name, path: b.path, version: b.version || null, embedded: !!b.embedded })),
             running: !!(H.current && H.current.running), update: H.update,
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
            // свой: сессия (окно --app, если открыто) не трогается —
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
  }
  async function stop(){
    if (H.current && H.current.running) cancelJob(H.current, "помощник останавливается");
    if (updater){ clearInterval(updater); updater = null; }
    await H.chain.catch(() => {});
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
async function postJson(port, p, body){
  try {
    await fetch("http://127.0.0.1:" + port + p, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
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
                       (H.browser.embedded ? " — свой: окно --app и обход вкладками одного браузера" :
                        (uiAvailable() ? " — поиск и окно приложения" : "")) +
                       " · профиль: " + H.profileDir);
  // прогрев первого запуска: создаём профиль обхода до первого «искать»,
  // чтобы поиск срабатывал и в первый раз — только вручную указанному
  // браузеру (--browser, отладка и тесты); собственный Chrome живёт сессией
  // (окно при старте или первый поиск) и в прогреве не нуждается
  if (!opts.noBrowser && H.browser && !H.browser.embedded) H.warm = warmupBrowser(H);
  // окно приложения: с этого момента жизненный цикл помощника — у окна.
  // Собственный Chrome сам и есть окно (--app, живёт сессию и дышит сердцем);
  // его нет — окно с предложением установки открываем в браузере по
  // умолчанию: это просто страница, никакого обхода в ней не идёт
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
                   createBrowserEnv: createBrowserEnv, probeBrowser: probeBrowser, downloadFile: downloadFile,
                   chromePlatform: chromePlatform, chromePackageUrl: chromePackageUrl, debDataTar: debDataTar,
                   sevenZipExe: sevenZipExe,
                   archiveCandidates: archiveCandidates, normalizeWinTree: normalizeWinTree, findChromeExe: findChromeExe,
                   CHROME_WIN_URL: CHROME_WIN_URL, CHROME_LINUX_URL: CHROME_LINUX_URL, BROWSER_DIR: BROWSER_DIR };
