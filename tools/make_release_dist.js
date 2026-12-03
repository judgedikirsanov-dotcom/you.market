// ============================================================================
// make_release_dist.js — сборщик папки выпуска dist/: архив расширения,
// пользовательский скрипт, архивы помощника для трёх систем, суммы SHA-256 и
// манифест latest.json.
//
//   node tools/make_release_dist.js                      — собрать в dist/
//   node tools/make_release_dist.js --out ПАПКА          — собрать в другую папку
//   node tools/make_release_dist.js --helper-dir ПАПКА   — где лежат архивы помощника
//        (по умолчанию apps/helper/build/; папки нет — архивы помощника не входят)
//   node tools/make_release_dist.js --require-helper     — без трёх архивов помощника
//        выпуск не собирается (код 1)
//   node tools/make_release_dist.js --check …            — ничего не писать: собрать
//        в памяти и сравнить с папкой; расхождение → код 1
//
// Архив расширения собирается здесь же, без внешнего zip: записи без сжатия и с
// одной датой у всех файлов, поэтому байты архива зависят только от содержимого.
// Повторная сборка на другой машине или в другой версии Node даёт тот же
// файл: суммы из релиза можно проверить, пересобрав выпуск из исходников.
// Файлы расширения лежат в корне архива — распакованную папку браузер
// принимает как есть («Загрузить распакованное»).
//
// Архивы помощника (шаг 6) собирает apps/helper/build.js на трёх машинах
// сборки — Windows и Linux (macOS — пауза с 3.7.0) — и приносит сценарий
// проверяются: состав архива, номер версии в build-info.json и в самом
// исполняемом файле, право запуска, — чтобы в выпуск не попал устаревший или
// чужой файл. Эти архивы пересборкой не воспроизводятся (исполняемый файл
// зависит от сборки Node на машине сборки) — их проверяют по SHA256SUMS.txt
// и аттестату.
//
// Сборка не начинается, если версии в репозитории не согласованы
// (tools/check_versions.js): в выпуск не может попасть файл со старым номером.
// Порядок выпуска описан в apps/web/README.md, раздел «Как выпустить версию».
// ============================================================================
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const versions = require("./versions");
const checkVersions = require("./check_versions");

const ROOT = versions.ROOT;
const EXT_DIR = path.join(ROOT, "apps", "ext");

// что из apps/ext уходит в архив расширения — перечислено по именам, чтобы
// случайный файл из папки (черновик, ключ, резервная копия) не попал в выпуск;
// тесты сверяют список с содержимым папки
const EXT_FILES = ["bg.js", "bridge-lib.js", "content-serp.js", "content-site.js",
                   "manifest.firefox.json", "manifest.json", "serp_allow.js"];
const EXT_ZIP = "filter-search-ext.zip";
const USERJS = "filter-search.user.js";
const SUMS = "SHA256SUMS.txt";
const LATEST = "latest.json";
// минимальная версия страницы, которая понимает формат данных с этим номером
// (поле format в version.json; номер 1 существует с версии 3.0.0, когда поле
// и появилось). Страница старее этой версии манифест не поймёт.
const FORMAT_MIN_PAGE = { 1: "3.0.0" };

// архивы помощника: по одному на систему сборки; порядок фиксированный.
// macOS временно без сборки (с 3.7.0): у GitHub неделями нет машин под
// arm64-джобы; вернуть fs-helper-macos-arm64.zip сюда, в матрицу release.yml
// и в release_notes.js, когда пул оживёт.
// Android — не архив, а готовый установочный файл fs-helper-android.apk (ставится
// одним касанием); рядом с ним лежит build-info-android.json — чем собран и с
// какой суммой: так папка выпуска проверяется и без Android SDK
const HELPER_DIR = path.join(ROOT, "apps", "helper", "build");
const HELPER_ZIPS = ["fs-helper-windows-x64.zip", "fs-helper-linux-x64.zip"];
const HELPER_APK = "fs-helper-android.apk";
const HELPER_APK_INFO = "build-info-android.json";
const HELPER_ALL = HELPER_ZIPS.concat([HELPER_APK]);
const HELPER_EXE = { "fs-helper-windows-x64.zip": "you-market-helper.exe",
                     "fs-helper-linux-x64.zip": "you-market-helper" };
// состав архива помощника — тот же, что кладёт apps/helper/build.js (по алфавиту).
// Windows: ещё и свой распаковщик 7z (7z.dll, 7z.exe и его лицензия) — им
// помощник вскрывает дистрибутив Chrome, не требуя установленного 7-Zip
function helperFiles(name){
  const extra = name === "fs-helper-windows-x64.zip" ? ["7z.dll", "7z.exe", "LICENSE-7zip.txt"] : [];
  return extra.concat(["LICENSE-nodejs.txt", "LICENSE.txt", "README.txt", "build-info.json", HELPER_EXE[name]]);
}
// строка, по которой в исполняемом файле помощника узнаётся номер версии
// (совпадает с versionNeedle в apps/helper/build.js)
const helperNeedle = (v) => '"name":"you-market-helper","version":"' + v + '"';
// страница с каналом помощника (понимает /search и /job на 127.0.0.1) — с 3.2.0
const HELPER_MIN_PAGE = "3.2.0";

// ZIP-запись без сжатия. Дата у всех файлов одна — 1980-01-01 00:00 (самая
// ранняя допустимая в формате): часы сборки на архив не влияют.
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;
const UTF8_FLAG = 0x0800;
const CRC_TABLE = (function(){
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++){
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf){
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// files: [{ name, data: Buffer }] — имена относительные, порядок = порядок в архиве
function zipStored(files){
  const local = [], central = [];
  let offset = 0;
  for (const f of files){
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);           // сигнатура локального заголовка
    lh.writeUInt16LE(20, 4);                   // версия спецификации 2.0
    lh.writeUInt16LE(UTF8_FLAG, 6);
    lh.writeUInt16LE(0, 8);                    // метод: без сжатия
    lh.writeUInt16LE(DOS_TIME, 10);
    lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(f.data.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);                   // без extra-поля
    local.push(lh, name, f.data);

    const ce = Buffer.alloc(46);
    ce.writeUInt32LE(0x02014b50, 0);           // сигнатура записи центрального каталога
    ce.writeUInt16LE(0x0314, 4);               // создан в Unix, спецификация 2.0
    ce.writeUInt16LE(20, 6);
    ce.writeUInt16LE(UTF8_FLAG, 8);
    ce.writeUInt16LE(0, 10);
    ce.writeUInt16LE(DOS_TIME, 12);
    ce.writeUInt16LE(DOS_DATE, 14);
    ce.writeUInt32LE(crc, 16);
    ce.writeUInt32LE(f.data.length, 20);
    ce.writeUInt32LE(f.data.length, 24);
    ce.writeUInt16LE(name.length, 28);
    ce.writeUInt16LE(0, 30);                   // extra
    ce.writeUInt16LE(0, 32);                   // комментарий
    ce.writeUInt16LE(0, 34);                   // номер диска
    ce.writeUInt16LE(0, 36);                   // внутренние атрибуты
    ce.writeUInt32LE((0o100644 << 16) >>> 0, 38);   // обычный файл, права 0644
    ce.writeUInt32LE(offset, 42);
    central.push(ce, name);
    offset += lh.length + name.length + f.data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);           // сигнатура конца архива
  eocd.writeUInt16LE(files.length, 8);         // всего записей
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(local.concat([cd, eocd]));
}

// чтение ZIP по центральному каталогу — записи без сжатия (метод 0) и deflate
// (метод 8). Так проверяются чужие архивы: помощника в выпуске.
// → { entries: [{ name, method, time, date, crc, csize, usize, attrs, data }] }
function readZip(buf){
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--){
    if (buf.readUInt32LE(i) === 0x06054b50){ eocd = i; break; }
  }
  if (eocd < 0) throw new Error("нет записи конца архива");
  const count = buf.readUInt16LE(eocd + 10), cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++){
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("нет записи центрального каталога №" + i);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const e = {
      name: buf.toString("utf8", p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10), time: buf.readUInt16LE(p + 12), date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16), csize: buf.readUInt32LE(p + 20), usize: buf.readUInt32LE(p + 24),
      attrs: buf.readUInt32LE(p + 38), offset: buf.readUInt32LE(p + 42)
    };
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(e.offset) !== 0x04034b50) throw new Error("нет локального заголовка у " + e.name);
    const dataStart = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(dataStart, dataStart + e.csize);
    if (e.method === 0) e.data = Buffer.from(raw);
    else if (e.method === 8) e.data = zlib.inflateRawSync(raw);
    else throw new Error("метод сжатия " + e.method + " у " + e.name + " не читается");
    if (e.data.length !== e.usize) throw new Error("размер " + e.name + " не совпадает с каталогом");
    if (zlib.crc32(e.data) !== e.crc) throw new Error("CRC-32 " + e.name + " не совпадает");
    entries.push(e);
  }
  return { entries: entries, cdEnd: p, eocd: eocd, size: buf.length };
}

function sha256(buf){
  return crypto.createHash("sha256").update(buf).digest("hex");
}

// файлы помощника из папки dir → [{ name, data, sha256, size }]; нет ни одного
// и required — ошибка; есть не все (три системы + Android) — ошибка; архив
// чужого выпуска — ошибка
function readHelpers(dir, version, required){
  const found = HELPER_ALL.filter(function(n){ return n !== HELPER_APK ? fs.existsSync(path.join(dir, n)) : false; });
  const foundApk = fs.existsSync(path.join(dir, HELPER_APK));
  const where = path.relative(process.cwd(), dir) || ".";
  if (!found.length && !foundApk){
    if (required)
      throw new Error("в " + where + " нет файлов помощника (нужны " + HELPER_ALL.join(", ") + ") — " +
                      "их собирают node apps/helper/build.js --out ПАПКА на Windows и Linux " +
                      "и node apps/helper-android/build.js --sdk ПАПКА --out ПАПКА на Android");
    return [];
  }
  const missing = HELPER_ALL.filter(function(n){
    return n === HELPER_APK ? !foundApk : found.indexOf(n) < 0;
  });
  if (missing.length)
    throw new Error("в " + where + " не все файлы помощника: нет " + missing.join(", ") + " — помощник входит в выпуск всеми системами сразу");
  const zips = HELPER_ZIPS.map(function(name){
    const data = fs.readFileSync(path.join(dir, name));
    let z;
    try { z = readZip(data); }
    catch (e){ throw new Error(name + ": архив не читается — " + e.message); }
    const names = z.entries.map(function(e){ return e.name; });
    const want = helperFiles(name);
    if (names.join("|") !== want.join("|"))
      throw new Error(name + ": в архиве " + names.join(", ") + ", а должно быть " + want.join(", "));
    const entry = function(n){ return z.entries[want.indexOf(n)].data; };
    let info;
    try { info = JSON.parse(entry("build-info.json").toString("utf8")); }
    catch (e){ throw new Error(name + ": build-info.json не читается"); }
    const platform = name.slice("fs-helper-".length, -".zip".length);
    if (info.name !== "you-market-helper" || info.version !== version || info.platform !== platform)
      throw new Error(name + ": build-info.json говорит «" + [info.name, info.version, info.platform].join(" ") + "», а выпускается you-market-helper " + version + " для " + platform);
    const exe = z.entries[want.length - 1];
    if (exe.name !== HELPER_EXE[name] || !exe.data.includes(Buffer.from(helperNeedle(version), "latin1")))
      throw new Error(name + ": в исполняемом файле помощника нет номера версии " + version + " — архив от другого выпуска");
    if (((exe.attrs >>> 16) & 0o111) === 0)
      throw new Error(name + ": исполняемый файл в архиве без права запуска");
    return { name: name, data: data, sha256: sha256(data), size: data.length, node: info.node };
  });
  // Android: подписанный установочный файл; сумма и размер — из build-info-android.json
  const apkData = fs.readFileSync(path.join(dir, HELPER_APK));
  if (apkData.length < 50000) throw new Error(HELPER_APK + ": подозрительно мал (" + apkData.length + " байт)");
  let apkInfo;
  try { apkInfo = JSON.parse(fs.readFileSync(path.join(dir, HELPER_APK_INFO), "utf8")); }
  catch (e){ throw new Error(HELPER_APK_INFO + " не читается — он нужен для проверки " + HELPER_APK); }
  if (apkInfo.name !== "you-market-helper-android" || apkInfo.platform !== "android" || apkInfo.version !== version)
    throw new Error(HELPER_APK + ": build-info-android.json говорит «" + [apkInfo.name, apkInfo.version, apkInfo.platform].join(" ") + "», а выпускается you-market-helper " + version + " для android");
  const apkSum = sha256(apkData);
  if (apkInfo.sha256 !== apkSum || apkInfo.size !== apkData.length)
    throw new Error(HELPER_APK + ": сумма или размер из build-info-android.json не совпадают с файлом — файл от другой сборки");
  return zips.concat([{ name: HELPER_APK, data: apkData, sha256: apkSum, size: apkData.length }]);
}

// собирает все файлы выпуска в память → { version, format, minPageVersion, files: { имя: Buffer }, helpers: [имена] }
// opts.helperDir   — папка с архивами помощника; undefined — apps/helper/build/,
//                    null/false — помощник в выпуск не входит (тесты без сборки)
// opts.requireHelper — без трёх архивов помощника ошибка
function build(opts){
  opts = opts || {};
  const res = checkVersions.check();
  if (res.problems.length)
    throw new Error("версии не согласованы — выпуск не собран:\n  " + res.problems.join("\n  "));

  const files = {};
  const ext = EXT_FILES.map(function(name){
    const file = path.join(EXT_DIR, name);
    if (!fs.existsSync(file)) throw new Error("нет файла расширения apps/ext/" + name);
    return { name: name, data: fs.readFileSync(file) };
  });
  files[EXT_ZIP] = zipStored(ext);
  files[USERJS] = fs.readFileSync(versions.FILES.userjs);

  const helperDir = opts.helperDir === undefined ? HELPER_DIR : opts.helperDir;
  const helpers = helperDir ? readHelpers(helperDir, res.version, !!opts.requireHelper) : [];
  const helperNames = helpers.map(function(h){ return h.name; });
  helperNames.forEach(function(n, i){ files[n] = helpers[i].data; });

  // суммы в формате coreutils: <сумма>  <имя> — так файл принимает sha256sum -c;
  // строки по алфавиту
  const describe = function(name){ return { sha256: sha256(files[name]), size: files[name].length }; };
  const installables = [EXT_ZIP, USERJS].concat(helperNames).sort();
  files[SUMS] = Buffer.from(installables.map(function(n){ return describe(n).sha256 + "  " + n; }).join("\n") + "\n", "utf8");

  const minPage = FORMAT_MIN_PAGE[res.format];
  if (!minPage) throw new Error("для формата данных " + res.format + " не задана минимальная версия страницы (FORMAT_MIN_PAGE)");
  const manifest = { version: res.version, format: res.format, minPageVersion: minPage, files: {}, sha256sums: SUMS };
  [EXT_ZIP, USERJS].forEach(function(n){
    const d = describe(n);
    manifest.files[n] = { path: n, sha256: d.sha256, size: d.size };
  });
  // блок помощника читает сам помощник (checkUpdate: номер версии для обновления);
  // страница старше HELPER_MIN_PAGE канала помощника не знает
  if (helpers.length){
    manifest.helper = { version: res.version, minPageVersion: HELPER_MIN_PAGE, files: {} };
    helpers.forEach(function(h){ manifest.helper.files[h.name] = { path: h.name, sha256: h.sha256, size: h.size }; });
  }
  files[LATEST] = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");

  return { version: res.version, format: res.format, minPageVersion: minPage, files: files, helpers: helperNames };
}

const plural = function(n, one, few, many){ return n + " " + (n % 10 === 1 && n % 100 !== 11 ? one : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? few : many)); };

if (require.main === module){
  const argv = process.argv.slice(2);
  const CHECK = argv.includes("--check");
  const REQUIRE = argv.includes("--require-helper");
  const oi = argv.indexOf("--out"), hi = argv.indexOf("--helper-dir");
  if (oi >= 0 && !argv[oi + 1]){ console.error("✗ --out передан без папки"); process.exit(2); }
  if (hi >= 0 && !argv[hi + 1]){ console.error("✗ --helper-dir передан без папки"); process.exit(2); }
  const out = path.resolve(oi >= 0 ? argv[oi + 1] : path.join(ROOT, "dist"));
  const helperDir = hi >= 0 ? path.resolve(argv[hi + 1]) : undefined;

  let built;
  try { built = build({ helperDir: helperDir, requireHelper: REQUIRE }); }
  catch (e){ console.error("✗ " + e.message); process.exit(1); }

  const names = Object.keys(built.files);
  const changed = [];
  for (const name of names){
    const file = path.join(out, name), want = built.files[name];
    const have = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (have && have.equals(want)) continue;
    if (!CHECK){
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(file, want);
    }
    changed.push(name);
  }
  if (CHECK){
    if (changed.length){
      console.error("✗ папка выпуска расходится со сборкой (" + built.version + "): " + changed.join(", "));
      console.error("   исправление: node tools/make_release_dist.js --out " + out + (helperDir ? " --helper-dir " + helperDir : ""));
      process.exit(1);
    }
    console.log("папка выпуска совпадает со сборкой: версия " + built.version + " (format " + built.format + "), " +
                plural(names.length, "файл", "файла", "файлов") + " в " + (path.relative(process.cwd(), out) || ".") + "/" +
                (built.helpers.length ? ", помощник: " + built.helpers.length + " системы" : ""));
  } else {
    const total = names.reduce(function(s, n){ return s + built.files[n].length; }, 0);
    console.log("папка выпуска собрана: версия " + built.version + " (format " + built.format + ", мин. страница " +
                built.minPageVersion + ") → " + (path.relative(process.cwd(), out) || ".") + "/ — " +
                (changed.length ? "записано " + changed.join(", ") : "все файлы уже актуальны") +
                " (" + plural(names.length, "файл", "файла", "файлов") + ", " + total + " байт" +
                (built.helpers.length ? "; помощник для Windows, Linux и Android" : "; без файлов помощника") + ")");
    names.forEach(function(n){ console.log("  " + sha256(built.files[n]).slice(0, 16) + "…  " + n + "  " + built.files[n].length + " байт"); });
  }
}

module.exports = { build: build, zipStored: zipStored, readZip: readZip, crc32: crc32, sha256: sha256, readHelpers: readHelpers,
                   helperFiles: helperFiles, helperNeedle: helperNeedle,
                   EXT_FILES: EXT_FILES, EXT_ZIP: EXT_ZIP, USERJS: USERJS, SUMS: SUMS, LATEST: LATEST,
                   FORMAT_MIN_PAGE: FORMAT_MIN_PAGE, HELPER_DIR: HELPER_DIR, HELPER_ZIPS: HELPER_ZIPS,
                   HELPER_EXE: HELPER_EXE, HELPER_MIN_PAGE: HELPER_MIN_PAGE, HELPER_APK: HELPER_APK,
                   HELPER_APK_INFO: HELPER_APK_INFO, HELPER_ALL: HELPER_ALL };
