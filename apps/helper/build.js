#!/usr/bin/env node
// ============================================================================
// build.js — сборка помощника в один исполняемый файл (шаг 6 дорожной карты):
// Windows, macOS и Linux собираются из одного коммита, каждый на своей машине.
//
//   node apps/helper/build.js                  → apps/helper/build/fs-helper-<система>-<архитектура>.zip
//   node apps/helper/build.js --out ПАПКА      → собрать в другую папку
//   node apps/helper/build.js --smoke          → после сборки прогнать tests/sea_smoke.js по готовому файлу
//   node apps/helper/build.js --bundle-only    → только текст сборки (.work/helper.bundle.cjs), без postject и архива
//   node apps/helper/build.js --license ФАЙЛ   → лицензия Node.js, если она не нашлась рядом с node
//   node apps/helper/build.js --keep           → оставить рабочие файлы (.work)
//
// Как это устроено (Node.js Single Executable Application, SEA):
//   1. текст: helper.js, в котором маркер сборки заменён объектом
//      { name, version, site, embedded: три библиотеки страницы } — helper.bundle.cjs;
//   2. блоб: node --experimental-sea-config собирает скрипт в helper.blob;
//   3. исполняемый файл: копия process.execPath, в которую postject вшивает блоб;
//   4. проверки: замок на месте, номер версии вшит, --version = version.json,
//      stderr пуст (без предупреждения об экспериментальной функции); со --smoke —
//      HTTP API и настоящий обход источников (tests/sea_smoke.js);
//   5. архив fs-helper-<система>-<архитектура>.zip: you-market-helper[.exe],
//      README.txt, LICENSE-nodejs.txt, build-info.json; Windows — ещё и свой
//      распаковщик 7z (7z.dll, 7z.exe, LICENSE-7zip.txt): им пользовательский
//      помощник распаковывает дистрибутив Chrome, ничего не устанавливая.
//
// Замок (sentinel fuse) — строка, по которой postject находит место блоба в
// исполняемом файле Node. В Node 24.22 это NODE_SEA_FUSE_…, в более ранних
// выпусках — NODE_SEA_BLOB_…; поэтому замок ищется в самом файле Node, а не
// задаётся в сценарии. После вставки файл нельзя strip — он перестаёт запускаться
// (проверено на Linux: Illegal instruction).
//
// postject берётся через npx (postject@1.0.0-alpha.6 — единственная внешняя
// программа сборки; репозиторий зависимостей не имеет). Исполняемый файл Node
// весит около 100 МБ, поэтому архив сжимается; записи в нём с одной датой и с
// правами Unix (you-market-helper после распаковки исполняемый). Байты архива
// зависят от сборки Node на машине сборки: суммы помощника проверяют по
// SHA256SUMS.txt и аттестату выпуска, а не пересборкой.
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const H = require("./helper.js");
const versions = require("../../tools/versions.js");

const ROOT = path.join(__dirname, "..", "..");
const HELPER_JS = path.join(__dirname, "helper.js");
const WEB_DIR = path.join(ROOT, "apps", "web");
const POSTJECT = "postject@1.0.0-alpha.6";
// замки для поиска в файле Node: новый (Node 24.22+) и прежний
const FUSES = ["NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", "NODE_SEA_BLOB_fce680ab2cc467b6e072b8b5df1996b2"];
// сам оператор в helper.js: const BUILD = /*__FS_BUILD__*/null/*__FS_END__*/;
// (упоминания маркеров в комментариях не считаются)
const MARKER = /\/\*__FS_BUILD__\*\/null\/\*__FS_END__\*\//g;
const EXE_NAME = process.platform === "win32" ? "you-market-helper.exe" : "you-market-helper";
const OS_NAME = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform] || null;
const ARCH_NAME = { x64: "x64", arm64: "arm64" }[process.arch] || null;
const PLATFORM = OS_NAME && ARCH_NAME ? OS_NAME + "-" + ARCH_NAME : null;
const ZIP_NAME = PLATFORM ? "fs-helper-" + PLATFORM + ".zip" : null;
// по алфавиту; LICENSE.txt — лицензия проекта, LICENSE-nodejs.txt — Node.js внутри.
// Windows: ещё и свой распаковщик 7z (7z.dll, 7z.exe и его лицензия) — им
// помощник вскрывает официальный дистрибутив Chrome; ставить 7-Zip на машину
// пользователя мы не просим, распаковщик едет в архиве рядом с программой
const ZIP_FILES = process.platform === "win32"
  ? ["7z.dll", "7z.exe", "LICENSE-7zip.txt", "LICENSE-nodejs.txt", "LICENSE.txt", "README.txt", "build-info.json", EXE_NAME]
  : ["LICENSE-nodejs.txt", "LICENSE.txt", "README.txt", "build-info.json", EXE_NAME];
// официальный 7-Zip Игоря Павлова (7-zip.org, лицензия LGPL): установщик
// качается при сборке, суммы проверяются, из него берутся 7z.exe и 7z.dll.
// Суммы зафиксированы: файл на 7-zip.org обновился — сборка падает, а не едет
// с непроверенным распаковщиком
const SEVEN_ZIP = {
  version: "26.06",
  url: "https://www.7-zip.org/a/7z2606-x64.exe",   // страница загрузки — 7-zip.org/download.html
  installer: "9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec",
  exe: "dc0493429fe28136fcb177a0e77c9875cbb3b0bff5f2f8eeba4df302e98cef76",
  dll: "500db9eb17f3c21b729ba41dd02ecfe1823da05028c7e4ba129084cc74cc364e",
  license: "519ac0a4bded9c18ea02e0afb71f663d8c47373bd9facd3ac96a79f51d77765d"
};
const SMOKE_TEST = path.join(__dirname, "tests", "sea_smoke.js");

class BuildError extends Error{}
// журнал сборки: --log ФАЙЛ — платформа, команды шагов и вывод, чтобы причину сбоя
// на сборщике (Windows, macOS) была видна по артефакту сценария, без входа в GitHub
const BUILD_LOG = [];
const logLine = (s) => { BUILD_LOG.push(String(s)); };
const fail = (msg) => { logLine("✗ " + msg); throw new BuildError(msg); };
const help = [
  "build.js — собрать локального помощника в один исполняемый файл",
  "  node apps/helper/build.js                  → apps/helper/build/fs-helper-<система>-<архитектура>.zip",
  "  --out ПАПКА      собрать в другую папку",
  "  --smoke          после сборки прогнать apps/helper/tests/sea_smoke.js (FS_HELPER_REQUIRE_BROWSER=1 — браузер обязателен)",
  "  --bundle-only    только текст сборки (.work/helper.bundle.cjs), без postject и архива",
  "  --license ФАЙЛ   лицензия Node.js, если она не нашлась рядом с node",
  "  --log ФАЙЛ       журнал сборки в файл (артефакт сценария — видно без входа в GitHub)",
  "  --keep           оставить рабочие файлы (.work)"
].join("\n");

// ---- 1. текст сборки ----------------------------------------------------------------
// helper.js с вшитым объектом сборки: номер версии, origin сайта, библиотеки
// страницы (внедряются во вкладки обхода) и страница приложения (index.html,
// app.js и остальные файлы сайта — помощник раздаёт их с 127.0.0.1). Маркер
// обязан быть ровно один раз.
function bundle(version, site){
  const src = fs.readFileSync(HELPER_JS, "utf8");
  const marks = src.match(MARKER);
  if (!marks || marks.length !== 1) fail("в helper.js маркер сборки /*__FS_BUILD__*/ должен быть ровно один раз, найдено " + (marks ? marks.length : 0));
  const embedded = {};
  H.LIB_FILES.concat(H.UI_FILES).forEach(function(name){
    // version.json — единственный из UI-файлов, что лежит в корне, а не в apps/web
    const file = name === "version.json" ? path.join(ROOT, "version.json") : path.join(WEB_DIR, name);
    if (!fs.existsSync(file)) fail("нет файла страницы apps/web/" + name);
    if (!embedded[name]) embedded[name] = fs.readFileSync(file, "utf8");
  });
  const info = { name: "you-market-helper", version: version, site: site, embedded: embedded };
  return { text: src.replace(MARKER, "/*__FS_BUILD__*/" + JSON.stringify(info) + "/*__FS_END__*/"), info: info };
}
// строка, по которой в исполняемом файле можно узнать номер вшитой версии
function versionNeedle(version){
  return '"name":"you-market-helper","version":"' + version + '"';
}

// ---- 2–3. блоб и исполняемый файл ------------------------------------------------------
// какой замок зашит в исполняемый файл Node
function findFuse(exeFile){
  const buf = fs.readFileSync(exeFile);
  for (const f of FUSES) if (buf.includes(Buffer.from(f, "latin1"))) return f;
  return null;
}

// лицензия Node.js: рядом с node (архив с nodejs.org: LICENSE в папке с node или
// на уровень выше), в системной документации (Debian/Ubuntu), иначе --license.
// Исполняемый файл Node уходит в архив пользователям — его лицензия тоже.
// opts.execPath / opts.systemPaths — для тестов
function findLicense(explicit, opts){
  opts = opts || {};
  if (explicit) return fs.existsSync(explicit) ? path.resolve(explicit) : fail("нет файла лицензии " + explicit);
  const dir = path.dirname(opts.execPath || process.execPath);
  const cands = [path.join(dir, "LICENSE"), path.join(dir, "..", "LICENSE")]
    .concat(opts.systemPaths || ["/usr/share/doc/nodejs/LICENSE", "/usr/share/doc/nodejs/copyright"]);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return fail("не найдена лицензия Node.js (исполняемый файл Node уходит в архив) — передайте --license ФАЙЛ");
}

function npxCommand(){
  const onPath = H.whichSync("npx");            // на Windows — npx.cmd через PATHEXT
  if (onPath) return onPath;
  const beside = path.join(path.dirname(process.execPath), process.platform === "win32" ? "npx.cmd" : "npx");
  if (fs.existsSync(beside)) return beside;
  return fail("нет npx — им запускается postject (" + POSTJECT + ")");
}

// ---- свой распаковщик 7z (только Windows) -------------------------------------------
// качаем официальный установщик 7-Zip, проверяем сумму, распаковываем системным
// 7z и забираем 7z.exe, 7z.dll и License.txt — они поедут в архив приложения.
// Системный 7z — требование сборщика (на CI Windows он есть; локальная сборка
// без него не соберётся); пользователю ничего ставить не нужно
async function fetch7zip(work, log){
  const setup = path.join(work, "7z-setup.exe");
  const outDir = path.join(work, "7z");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  log("качаю 7-Zip " + SEVEN_ZIP.version + " с 7-zip.org…");
  const r = await fetch(SEVEN_ZIP.url, { redirect: "follow", signal: AbortSignal.timeout(120000) });
  if (!r.ok) fail("7-zip.org ответил " + r.status + " на установщик 7-Zip " + SEVEN_ZIP.version);
  const buf = Buffer.from(await r.arrayBuffer());
  const sum = crypto.createHash("sha256").update(buf).digest("hex");
  if (sum !== SEVEN_ZIP.installer)
    fail("SHA256 установщика 7-Zip не совпал (" + sum + ") — файл на 7-zip.org обновился? проверьте и обновите суммы в build.js");
  fs.writeFileSync(setup, buf);
  const sevenZip = H.whichSync("7z");
  if (!sevenZip)
    fail("нет системного 7z — им распаковывается установщик 7-Zip при сборке (на CI Windows он есть; локально поставьте с 7-zip.org)");
  run(sevenZip, ["x", "-y", "-o" + outDir, setup]);
  const want = function(name, sha){
    const p = path.join(outDir, name);
    if (!fs.existsSync(p)) fail("в установщике 7-Zip нет файла " + name);
    const got = crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    if (got !== sha) fail("SHA256 " + name + " из установщика 7-Zip не совпал (" + got + ")");
    return p;
  };
  return { exe: want("7z.exe", SEVEN_ZIP.exe), dll: want("7z.dll", SEVEN_ZIP.dll),
           license: want("License.txt", SEVEN_ZIP.license) };
}

// запуск внешней программы; код не 0 или ошибка запуска — ошибка сборки с хвостом вывода.
// В Windows npx — это .cmd, его запускаем через shell, и аргумент с пробелом закавычиваем
function run(cmd, args, opts){
  opts = opts || {};
  const useShell = process.platform === "win32" && !opts.noShell;
  const finalArgs = useShell ? args.map(function(a){ return /\s/.test(a) ? '"' + a + '"' : a; }) : args;
  const r = spawnSync(cmd, finalArgs, { cwd: opts.cwd || undefined, encoding: "utf8", timeout: opts.timeout || 600000,
                                        shell: useShell, maxBuffer: 32 * 1024 * 1024 });
  const out = String(r.stdout || "") + String(r.stderr || "");
  logLine("$ " + path.basename(cmd) + " " + args.join(" "));
  if (out.trim()) logLine(out.trim().split("\n").slice(-40).join("\n"));
  if (r.error) fail("не удалось запустить " + path.basename(cmd) + " — " + r.error.message);
  if (r.status !== 0) fail(path.basename(cmd) + " " + args.join(" ") + " — код " + r.status + "\n" + out.trim().slice(-1500));
  return out;
}

// вшить блоб в исполняемый файл. На macOS подпись файла нужно снять до вставки
// и поставить заново (ad-hoc) после — иначе система не запустит файл.
// Имя сегмента Mach-O — NODE_SEA, как в документации Node: по нему загрузчик
// ищет блоб; с другим именем файл собирается, но падает при запуске
function inject(exe, blob, fuse, log){
  if (process.platform === "darwin") removeSignature(exe);
  const args = ["--yes", POSTJECT, exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", fuse];
  if (process.platform === "darwin") args.push("--macho-segment-name", "NODE_SEA");
  log("вшиваю блоб (postject, замок " + fuse.slice(0, 13) + "…)");
  const out = run(npxCommand(), args);
  if (!/Injection done/i.test(out)) fail("postject не сообщил о вставке блоба:\n" + out.trim().slice(-1500));
  if (process.platform === "darwin") run("codesign", ["--sign", "-", exe], { noShell: true });
}
// снять подпись macOS; файл без подписи — не ошибка (сигнатуры может не быть
// у самодельной сборки Node), остальные сбои codesign — ошибка сборки
function removeSignature(exe){
  const r = spawnSync("codesign", ["--remove-signature", exe], { encoding: "utf8", timeout: 60000 });
  const out = String(r.stdout || "") + String(r.stderr || "");
  if (r.status === 0 || /not signed/i.test(out)) return;
  fail("codesign --remove-signature " + path.basename(exe) + " — " + (r.error ? r.error.message : "код " + r.status) + ":\n" + out.trim().slice(-800));
}

// Windows: переключить подсистему PE с консольной (3) на графическую (2) —
// двойной щелчок открывает окно приложения, а не чёрную консоль. Запись
// Subsystem стоит в необязательном заголовке PE32+ по смещению e_lfanew + 92
// (сигнатура 4 байта + COFF-заголовок 20 + 68 внутри Optional Header).
// Запуск из терминала и с перенаправленным выводом работает как раньше —
// терминальные ручки остаются; без них libuv молча игнорирует запись в stdout.
function setGuiSubsystem(exe){
  const buf = fs.readFileSync(exe);
  const pe = buf.readUInt32LE(0x3c);
  if (buf.readUInt32LE(pe) !== 0x00004550) fail("не PE-файл: " + exe);
  if (buf.readUInt16LE(pe + 92) !== 3) fail("подсистема PE не консольная (3) — неожиданный исполняемый файл Node");
  buf.writeUInt16LE(2, pe + 92);
  fs.writeFileSync(exe, buf);
}

// ---- 4. проверки готового файла -------------------------------------------------------
function verify(exe, version, fuse){
  const buf = fs.readFileSync(exe);
  if (!buf.includes(Buffer.from(fuse, "latin1"))) fail("после вставки замок " + fuse + " не найден в " + exe);
  if (!buf.includes(Buffer.from(versionNeedle(version), "latin1"))) fail("в " + exe + " нет номера версии " + version);
  const r = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 60000 });
  if (r.error) fail(exe + " не запускается — " + r.error.message);
  if (r.status !== 0) fail(exe + " --version — код " + r.status + (r.signal ? " (сигнал " + r.signal + ")" : "") + ": " + String(r.stderr).slice(0, 300));
  if (r.stdout.trim() !== version) fail(exe + " --version напечатал «" + r.stdout.trim() + "», а должно быть " + version);
  if (String(r.stderr).trim()) fail(exe + " --version пишет в stderr (должно быть пусто): " + String(r.stderr).trim().slice(0, 300));
  return buf.length;
}

// ---- 5. архив --------------------------------------------------------------------------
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
const DOS_DATE = (1 << 5) | 1;   // 1980-01-01, время 00:00 — у всех записей одна дата
// ZIP со сжатием deflate: files: [{ name, data, mode }] → Buffer
function zipDeflate(files){
  const local = [], central = [];
  let offset = 0;
  for (const f of files){
    const name = Buffer.from(f.name, "utf8");
    const raw = zlib.deflateRawSync(f.data);
    const crc = zlib.crc32(f.data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);           // сигнатура локального заголовка
    lh.writeUInt16LE(20, 4);                   // спецификация 2.0
    lh.writeUInt16LE(0x0800, 6);               // имя в UTF-8
    lh.writeUInt16LE(8, 8);                    // метод: deflate
    lh.writeUInt16LE(0, 10);                   // время
    lh.writeUInt16LE(DOS_DATE, 12);            // дата
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(raw.length, 18);
    lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(lh, name, raw);

    const ce = Buffer.alloc(46);
    ce.writeUInt32LE(0x02014b50, 0);           // запись центрального каталога
    ce.writeUInt16LE(0x0314, 4);               // создан в Unix — старшие биты атрибутов читаются как права
    ce.writeUInt16LE(20, 6);
    ce.writeUInt16LE(0x0800, 8);
    ce.writeUInt16LE(8, 10);
    ce.writeUInt16LE(0, 12);
    ce.writeUInt16LE(DOS_DATE, 14);
    ce.writeUInt32LE(crc, 16);
    ce.writeUInt32LE(raw.length, 20);
    ce.writeUInt32LE(f.data.length, 24);
    ce.writeUInt16LE(name.length, 28);
    ce.writeUInt16LE(0, 30);                   // extra
    ce.writeUInt16LE(0, 32);                   // комментарий
    ce.writeUInt16LE(0, 34);                   // номер диска
    ce.writeUInt16LE(0, 36);                   // внутренние атрибуты
    ce.writeUInt32LE(((f.mode || 0o100644) << 16) >>> 0, 38);
    ce.writeUInt32LE(offset, 42);
    central.push(ce, name);
    offset += lh.length + name.length + raw.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat(local.concat([cd, eocd]));
}

function readmeText(version, nodeVersion){
  return [
    "you.market — приложение поиска товаров (локальный помощник), версия " + version,
    "Сайт (запасной путь): " + versions.SITE,
    "",
    "Что это. При первом запуске программа сама открывает окно приложения (в",
    "браузере по умолчанию) с предложением установить собственный Chrome —",
    "весь поиск идёт только в нём, невидимо, без всплывающих окон: поисковики",
    "и магазины обходит безголовый браузер в папке приложения, экран не",
    "мигает; ваши браузеры и настройки не трогаются. Установка — одна",
    "кнопка; после неё страница приложения (строка поиска, карточки товаров,",
    "источники с ценами) остаётся тем же окном в браузере по умолчанию —",
    "как отдельная программа, без адресной строки. При антиботе помощник",
    "поднимает окно проверки: пройдите её, поиск продолжится сам.",
    "",
    "Программа самодостаточна: ставить на компьютер ничего не нужно.",
    "Внутри исполняемого файла — среда Node.js " + nodeVersion + " (лицензия — в",
    "LICENSE-nodejs.txt), рядом с ним — распаковщик 7z (7z.exe, 7z.dll;",
    "лицензия — в LICENSE-7zip.txt): им программа распаковывает свой Chrome",
    "в папку приложения. Все данные — в папке you-market-helper-data рядом",
    "с программой: профили обхода и проверок, свой Chrome",
    "(you-market-helper-data/browser), журнал. Удалить программу и всё,",
    "что она создала, — удалить папку приложения.",
    "",
    "Как запустить.",
    "  Windows. Распакуйте архив ЦЕЛИКОМ (не один exe-файл: 7z.exe и 7z.dll",
    "          должны лежать рядом с you-market-helper.exe) и запустите",
    "          you-market-helper.exe двойным щелчком — откроется окно",
    "          приложения. Второй щелчок, если помощник уже запущен, просто",
    "          откроет окно ещё раз.",
    "  macOS.   Распакуйте, затем в Терминале один раз:",
    "             chmod +x you-market-helper && ./you-market-helper",
    "  Linux.   Распакуйте, затем:",
    "             chmod +x you-market-helper && ./you-market-helper",
    "Окно консоли не открывается: жизненный цикл — у страницы приложения.",
    "Закрыли окно (вкладку) или нажали «закрыть» в приложении — программа",
    "остановилась. Запускать из Терминала (macOS, Linux) можно и без окна:",
    "ключи — в --help.",
    "",
    "Если окно не открылось само — откройте в браузере адрес",
    "  http://127.0.0.1:8765/",
    "Сайт you.market работает и сам по себе (из браузера) — это запасной путь:",
    "там те же поиск и карточки, а эта программа служит ему «локальным обходчиком».",
    "",
    "Программа не подписана сертификатом, поэтому Windows SmartScreen и macOS",
    "предупредят о неизвестной программе: «Подробнее → Всё равно запустить», а на",
    "macOS — правый щелчок по файлу → «Открыть» или в Терминале",
    "  xattr -d com.apple.quarantine ./you-market-helper",
    "",
    "Файл собран сценарием release в репозитории",
    "  https://github.com/" + versions.REPO,
    "по метке v" + version + ". Сумма файла — в SHA256SUMS.txt того же выпуска,",
    "аттестат сборки — на странице релиза. Лицензия — в LICENSE.txt",
    "(использование и изменение без согласия правообладателя запрещены).",
    "",
    "Ключи командной строки: you-market-helper --help",
    ""
  ].join("\n");
}

function platformLabel(){
  return PLATFORM || (process.platform + "-" + process.arch);
}

// ---- сборка целиком ---------------------------------------------------------------------
// opts: { out, smoke, bundleOnly, keep, license, log } → { version, platform, zip, exe, size }
async function build(opts){
  opts = opts || {};
  const log = opts.log || console.log;
  if (!PLATFORM) fail("сборка на " + process.platform + "/" + process.arch + " не предусмотрена (windows, macos, linux; x64, arm64)");
  const ver = versions.readVersion();
  const out = path.resolve(opts.out || path.join(__dirname, "build"));
  const work = path.join(out, ".work");
  fs.mkdirSync(work, { recursive: true });

  const b = bundle(ver.version, H.SITE_ORIGIN);
  const bundleFile = path.join(work, "helper.bundle.cjs");
  fs.writeFileSync(bundleFile, b.text);
  log("текст сборки: helper.bundle.cjs, " + b.text.length + " знаков; библиотеки: " +
      H.LIB_FILES.map(function(n){ return n + " (" + b.info.embedded[n].length + ")"; }).join(", "));
  if (opts.bundleOnly) return { version: ver.version, platform: PLATFORM, bundle: bundleFile };

  const config = { main: "helper.bundle.cjs", output: "helper.blob", disableExperimentalSEAWarning: true,
                   useSnapshot: false, useCodeCache: false };
  const configFile = path.join(work, "sea-config.json");
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");
  log("собираю блоб (node --experimental-sea-config)");
  run(process.execPath, ["--experimental-sea-config", "sea-config.json"], { cwd: work, noShell: true });
  const blob = path.join(work, "helper.blob");
  if (!fs.existsSync(blob)) fail("блоб не создан: " + blob);

  const dir = path.join(out, "fs-helper-" + PLATFORM);
  const exe = path.join(dir, EXE_NAME);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  log("копирую Node.js " + process.version + " (" + path.basename(process.execPath) + ")");
  fs.copyFileSync(process.execPath, exe);
  fs.chmodSync(exe, 0o755);
  const fuse = findFuse(exe);
  if (!fuse) fail("в " + process.execPath + " нет замка для SEA (" + FUSES.join(" / ") + ") — эта сборка Node не поддерживает один исполняемый файл; поставьте Node.js с nodejs.org");
  inject(exe, blob, fuse, log);
  if (process.platform === "win32"){
    setGuiSubsystem(exe);
    log("подсистема PE переключена на графическую — двойной щелчок открывает окно приложения, без консоли");
  }
  const size = verify(exe, ver.version, fuse);
  log("проверки прошли: замок на месте, версия " + ver.version + " вшита, --version отвечает, stderr пуст");

  if (opts.smoke){
    log("прогоняю tests/sea_smoke.js по собранному файлу");
    const r = spawnSync(process.execPath, [SMOKE_TEST, exe], { encoding: "utf8", timeout: 900000, maxBuffer: 32 * 1024 * 1024 });
    process.stdout.write(r.stdout || "");
    if (r.error || r.status !== 0) process.stderr.write(r.stderr || "");
    // смоук — в журнал сборки: без этого аннотация сбоя показывает только
    // строку-обёртку, а настоящая причина остаётся в терминале runner-а
    String((r.stdout || "") + (r.stderr || "")).split("\n").forEach((l) => logLine(l));
    if (r.error || r.status !== 0){
      fail("проверка собранного файла не прошла (код " + (r.error ? r.error.message : r.status) + ")");
    }
  }

  // свой распаковщик: качается при сборке и едет в архив рядом с программой —
  // распаковка дистрибутива Chrome не требует от пользователя установленного 7-Zip
  let sz = null;
  if (process.platform === "win32") sz = await fetch7zip(work, log);

  const license = findLicense(opts.license);
  const projectLicense = path.join(ROOT, "LICENSE");
  if (!fs.existsSync(projectLicense)) fail("нет лицензии проекта " + projectLicense);
  const info = { name: "you-market-helper", version: ver.version, platform: PLATFORM, node: process.version, built: new Date().toISOString(),
                 sevenzip: sz ? SEVEN_ZIP.version : undefined };
  const files = [
    { name: EXE_NAME, data: fs.readFileSync(exe), mode: 0o100755 },
    { name: "LICENSE-nodejs.txt", data: fs.readFileSync(license), mode: 0o100644 },
    { name: "LICENSE.txt", data: fs.readFileSync(projectLicense), mode: 0o100644 },
    { name: "README.txt", data: Buffer.from(readmeText(ver.version, process.version), "utf8"), mode: 0o100644 },
    { name: "build-info.json", data: Buffer.from(JSON.stringify(info, null, 2) + "\n", "utf8"), mode: 0o100644 }
  ];
  if (sz){
    files.push({ name: "7z.dll", data: fs.readFileSync(sz.dll), mode: 0o100755 });
    files.push({ name: "7z.exe", data: fs.readFileSync(sz.exe), mode: 0o100755 });
    files.push({ name: "LICENSE-7zip.txt", data: fs.readFileSync(sz.license), mode: 0o100644 });
  }
  // порядок записей — по алфавиту (ZIP_FILES); сборка выше идёт по ролям
  const order = (x, y) => ZIP_FILES.indexOf(x.name) - ZIP_FILES.indexOf(y.name);
  files.sort(order);
  files.forEach(function(f){ fs.writeFileSync(path.join(dir, f.name), f.data); });
  const zip = zipDeflate(files);
  const zipFile = path.join(out, ZIP_NAME);
  fs.writeFileSync(zipFile, zip);
  if (!opts.keep) fs.rmSync(work, { recursive: true, force: true });
  return { version: ver.version, platform: PLATFORM, zip: zipFile, exe: exe, exeSize: size, zipSize: zip.length,
           sha256: crypto.createHash("sha256").update(zip).digest("hex"), node: process.version };
}

async function main(argv){
  const o = { out: null, smoke: false, bundleOnly: false, keep: false, license: null, logFile: null };
  for (let i = 0; i < argv.length; i++){
    const a = argv[i];
    const val = function(what){ if (i + 1 >= argv.length){ console.error("✗ " + a + " — не хватает значения (" + what + ")"); process.exit(2); } return argv[++i]; };
    if (a === "--out") o.out = val("папка");
    else if (a === "--smoke") o.smoke = true;
    else if (a === "--bundle-only") o.bundleOnly = true;
    else if (a === "--keep") o.keep = true;
    else if (a === "--license") o.license = val("файл");
    else if (a === "--log") o.logFile = val("файл");
    else if (a === "--help" || a === "-h"){ console.log(help); return 0; }
    else { console.error("✗ неизвестный ключ «" + a + "» — node apps/helper/build.js --help"); return 2; }
  }
  logLine("node " + process.version + " · " + process.execPath + " · " + process.platform + "-" + process.arch +
          " · версия " + (versions.readVersion() || {}).version);
  if (o.logFile) o.log = function(s){ console.log(s); logLine(s); };
  let res;
  let code = 0;
  try { res = await build(o); }
  catch (e){
    console.error("✗ " + (e instanceof BuildError ? e.message : (e && e.stack || e)));
    code = 1;
  }
  if (o.logFile){
    try { fs.writeFileSync(o.logFile, BUILD_LOG.join("\n") + "\n"); }
    catch (e){ console.error("✗ не записался журнал сборки " + o.logFile + " — " + e.message); }
  }
  if (code) return 1;
  if (o.bundleOnly){
    console.log("текст сборки готов: " + res.bundle + " (версия " + res.version + ", " + res.platform + ")");
  } else {
    console.log("помощник собран: версия " + res.version + " для " + res.platform + " (Node.js " + res.node + ") → " +
                path.relative(process.cwd(), path.dirname(res.zip)) + "/");
    console.log("  " + ZIP_NAME + "  " + res.zipSize + " байт  sha256 " + res.sha256);
    console.log("  fs-helper-" + res.platform + "/" + EXE_NAME + "  " + res.exeSize + " байт — исполняемый, не подписан");
  }
  return 0;
}

if (require.main === module){
  main(process.argv.slice(2)).then(function(code){ process.exit(code); },
    function(e){ console.error("✗ " + (e && e.message || e)); process.exit(1); });
}

module.exports = { build: build, bundle: bundle, versionNeedle: versionNeedle, findFuse: findFuse, findLicense: findLicense,
                   zipDeflate: zipDeflate, crc32: crc32, readmeText: readmeText,
                   PLATFORM: PLATFORM, ZIP_NAME: ZIP_NAME, EXE_NAME: EXE_NAME, ZIP_FILES: ZIP_FILES, OS_NAME: OS_NAME, ARCH_NAME: ARCH_NAME,
                   POSTJECT: POSTJECT, FUSES: FUSES, BuildError: BuildError };
