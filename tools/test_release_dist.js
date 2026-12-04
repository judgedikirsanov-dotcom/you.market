// ============================================================================
// test_release_dist.js — тесты выпуска (шаг 5): папка dist/, архив расширения,
// суммы SHA-256, манифест latest.json, воспроизводимость сборки, сверка версий
// и заметки о выпуске. Сеть не нужна.
//   node tools/test_release_dist.js → «ВСЕ ТЕСТЫ ВЫПУСКА ЗЕЛЁНЫЕ»
// Архив в тестах читается собственной читалкой (центральный каталог, CRC от
// zlib.crc32), суммы считаются crypto — то есть не тем кодом, что собирает.
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const versions = require("./versions");
const dist = require("./make_release_dist");
const notes = require("./release_notes");
const checkVersions = require("./check_versions");

let passedCount = 0, failedCount = 0;
function ok(cond, name, extra){
  if (cond){ passedCount++; console.log("  ✓ " + name); }
  else { failedCount++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name){
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + String(g).slice(0, 200) + ", ожидалось " + String(w).slice(0, 200));
}
const sha = function(buf){ return crypto.createHash("sha256").update(buf).digest("hex"); };
const sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
const has = function(cmd){ return spawnSync(cmd, ["--version"], { stdio: "ignore" }).error === undefined; };

// самостоятельная читалка ZIP: записи центрального каталога + данные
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
    const e = {
      method: buf.readUInt16LE(p + 10), time: buf.readUInt16LE(p + 12), date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16), csize: buf.readUInt32LE(p + 20), usize: buf.readUInt32LE(p + 24),
      nameLen: buf.readUInt16LE(p + 28), extraLen: buf.readUInt16LE(p + 30), commentLen: buf.readUInt16LE(p + 32),
      attrs: buf.readUInt32LE(p + 38), offset: buf.readUInt32LE(p + 42)
    };
    e.name = buf.toString("utf8", p + 46, p + 46 + e.nameLen);
    p += 46 + e.nameLen + e.extraLen + e.commentLen;
    if (buf.readUInt32LE(e.offset) !== 0x04034b50) throw new Error("нет локального заголовка у " + e.name);
    const dataStart = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    const raw = buf.subarray(dataStart, dataStart + e.csize);
    e.data = e.method === 0 ? Buffer.from(raw) : e.method === 8 ? zlib.inflateRawSync(raw) : null;
    entries.push(e);
  }
  return { entries: entries, cdEnd: p, eocd: eocd, size: buf.length };
}

// dirC — пустая папка: у команд без --helper-dir архивов помощника нет, и выпуск
// получается детерминированно без них (как на свежей checkout-машине)
let dirC = null;
function raw(args){
  const r = spawnSync(process.execPath, [path.join(__dirname, "make_release_dist.js")].concat(args), { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
// команды без --helper-dir получают пустую папку помощника; неполные команды
// (например, --out без значения) идут как есть — иначе ключ съест дописанное
function run(args){
  return raw(args.indexOf("--helper-dir") < 0 ? args.concat(["--helper-dir", dirC]) : args);
}
const failsWith = function(fn){ try { fn(); return ""; } catch (e){ return e.message; } };
function runNotes(args){
  const r = spawnSync(process.execPath, [path.join(__dirname, "release_notes.js")].concat(args), { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function tmp(prefix){ return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmrf(dir){ try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){} }

(async function(){
  const ver = versions.readVersion();
  const built = dist.build({ helperDir: null });

  console.log("сборка папки выпуска");
  (function(){
    eq(built.version, ver.version, "версия выпуска = version.json");
    eq(Object.keys(built.files), [dist.EXT_ZIP, dist.USERJS, dist.SUMS, dist.LATEST], "четыре файла в фиксированном порядке");
    ok(built.files[dist.USERJS].equals(fs.readFileSync(versions.FILES.userjs)), "скрипт в выпуске — байт в байт файл репозитория");
    const sumLines = built.files[dist.SUMS].toString("utf8").split("\n");
    eq(sumLines[sumLines.length - 1], "", "файл сумм заканчивается переводом строки");
    const rows = sumLines.filter(Boolean).map(function(l){
      const m = /^([0-9a-f]{64})  ([\w.-]+)$/.exec(l);
      ok(!!m, "строка сумм в формате coreutils (два пробела, маленькие буквы)", l);
      return m ? { sha256: m[1], name: m[2] } : null;
    }).filter(Boolean);
    eq(rows.map(function(r){ return r.name; }), [dist.EXT_ZIP, dist.USERJS], "суммы даны для архива и скрипта, по алфавиту");
    rows.forEach(function(r){
      eq(r.sha256, sha(built.files[r.name]), "сумма «" + r.name + "» совпадает с файлом (crypto)");
      ok(r.sha256 === dist.sha256(built.files[r.name]), "внутренний sha256 сборщика согласован с crypto");
    });

    const latest = JSON.parse(built.files[dist.LATEST].toString("utf8"));
    eq([latest.version, latest.format, latest.minPageVersion],
       [ver.version, ver.format, dist.FORMAT_MIN_PAGE[ver.format]], "манифест: версия, формат, минимальная версия страницы");
    eq(Object.keys(latest.files), [dist.EXT_ZIP, dist.USERJS], "манифест описывает архив и скрипт");
    Object.keys(latest.files).forEach(function(n){
      eq(latest.files[n], { path: n, sha256: sha(built.files[n]), size: built.files[n].length }, "манифест: «" + n + "» — путь, сумма, размер");
    });
    eq(latest.sha256sums, dist.SUMS, "манифест называет файл сумм");
    ok(built.files[dist.LATEST].toString("utf8").endsWith("}\n"), "манифест — JSON с переводом строки в конце");
    ok(built.files[dist.LATEST].toString("utf8").indexOf("{\n  \"version\"") === 0, "манифест читаем: отступ 2 пробела");
  })();

  console.log("архив расширения");
  (function(){
    const z = readZip(built.files[dist.EXT_ZIP]);
    const names = z.entries.map(function(e){ return e.name; });
    // в папке есть ещё каталог tests/ — в архив идут только файлы по именам
    const extDir = path.join(versions.ROOT, "apps", "ext");
    const onDisk = fs.readdirSync(extDir).filter(function(f){ return fs.statSync(path.join(extDir, f)).isFile(); }).sort();
    ok(fs.readdirSync(extDir).some(function(f){ return f === "tests"; }), "в папке расширения есть каталог tests (не файл выпуска)");
    eq(dist.EXT_FILES.slice().sort(), onDisk, "в архив попадают все файлы apps/ext и только они");
    eq(names, onDisk, "записи архива — файлы apps/ext по алфавиту");
    ok(!names.some(function(n){ return /^tests\//.test(n); }), "тесты в архив расширения не попадают");
    eq(new Set(names).size, names.length, "имена в архиве не повторяются");
    ok(names.every(function(n){ return !/[\\\/]/.test(n) && /^[\w.-]+\.(js|json)$/.test(n); }), "файлы лежат в корне архива, имена без каталогов");
    z.entries.forEach(function(e){
      const src = fs.readFileSync(path.join(versions.ROOT, "apps", "ext", e.name));
      ok(e.data && e.data.equals(src), "содержимое «" + e.name + "» совпадает с репозиторием");
      eq(e.crc, zlib.crc32(src), "CRC-32 «" + e.name + "» (zlib.crc32)");
      eq([e.csize, e.usize], [src.length, src.length], "размеры «" + e.name + "»: сжатый = несжатый (без сжатия)");
    });
    const m = JSON.parse(z.entries.find(function(e){ return e.name === "manifest.json"; }).data.toString("utf8"));
    const mf = JSON.parse(z.entries.find(function(e){ return e.name === "manifest.firefox.json"; }).data.toString("utf8"));
    eq([m.version, mf.version], [ver.version, ver.version], "в обоих манифестах внутри архива — номер выпуска");
    eq(m.manifest_version, 3, "манифест Chromium внутри архива читается (Manifest V3)");
    ok(!!mf.browser_specific_settings, "манифест Firefox внутри архива читается (gecko id)");
    eq(new Set(z.entries.map(function(e){ return e.date + "/" + e.time; })).size, 1, "у всех записей одна дата — часы сборки не влияют");
    ok(z.cdEnd === z.eocd && z.eocd + 22 === z.size, "за центральным каталогом сразу конец архива, без мусора");
    if (has("unzip")){
      const t = tmp("ym-unzip-");
      fs.writeFileSync(path.join(t, "ext.zip"), built.files[dist.EXT_ZIP]);
      const r = spawnSync("unzip", ["-tq", path.join(t, "ext.zip")], { encoding: "utf8" });
      ok(r.status === 0 && /No errors detected/.test(r.stdout), "unzip -t: архив цел", (r.stdout + r.stderr).trim().slice(0, 120));
      rmrf(t);
    } else console.log("  · unzip не установлен — пропущено");
  })();

  console.log("воспроизводимость");
  (function(){
    const again = dist.build({ helperDir: null });
    Object.keys(built.files).forEach(function(n){
      ok(built.files[n].equals(again.files[n]), "повторная сборка в памяти: «" + n + "» байт в байт");
    });
  })();

  const dirA = tmp("ym-rel-a-"), dirB = tmp("ym-rel-b-");
  dirC = tmp("ym-rel-c-");
  try {
    console.log("командная строка");
    let r = run(["--out", dirA]);
    ok(r.code === 0, "--out: код 0", r.err.trim().slice(0, 160));
    ok(/папка выпуска собрана/.test(r.out), "--out: сообщение о сборке");
    eq(fs.readdirSync(dirA).sort(), [dist.SUMS, dist.EXT_ZIP, dist.USERJS, dist.LATEST].sort(), "в папке ровно четыре файла");
    ok(fs.readFileSync(path.join(dirA, dist.EXT_ZIP)).equals(built.files[dist.EXT_ZIP]), "архив на диске = архив в памяти");
    r = run(["--check", "--out", dirA]);
    ok(r.code === 0, "--check на свежей папке: код 0", r.err.trim().slice(0, 160));

    // вторая сборка двумя секундами позже: у записей фиксированная дата, архив тот же
    await sleep(2100);
    r = run(["--out", dirB]);
    ok(r.code === 0, "вторая сборка в другую папку: код 0", r.err.trim().slice(0, 160));
    [dist.EXT_ZIP, dist.USERJS, dist.SUMS, dist.LATEST].forEach(function(n){
      ok(fs.readFileSync(path.join(dirA, n)).equals(fs.readFileSync(path.join(dirB, n))), "через 2 секунды «" + n + "» байт в байт");
    });

    const sumsFile = path.join(dirA, dist.SUMS);
    fs.writeFileSync(sumsFile, fs.readFileSync(sumsFile, "utf8").replace(/^[0-9a-f]/, (c) => c === "0" ? "1" : "0"));
    r = run(["--check", "--out", dirA]);
    ok(r.code === 1 && r.err.indexOf(dist.SUMS) > 0, "--check ловит испорченный файл сумм (код 1, назван файл)", r.err.trim().slice(0, 160));
    fs.unlinkSync(path.join(dirA, dist.LATEST));
    r = run(["--check", "--out", dirA]);
    ok(r.code === 1 && r.err.indexOf(dist.LATEST) > 0, "--check ловит отсутствующий манифест", r.err.trim().slice(0, 160));
    r = raw(["--out"]);
    ok(r.code === 2, "--out без папки: код 2", "код " + r.code);
    r = run(["--check", "--out", dirC]);
    ok(r.code === 1, "--check пустой папки: код 1", "код " + r.code);

    console.log("архивы помощника (шаг 6)");
    const dirH = tmp("ym-helper-");
    try {
      const B = require(path.join(versions.ROOT, "apps", "helper", "build.js"));
      eq(dist.helperNeedle(ver.version), B.versionNeedle(ver.version), "строка-метка версии у сборщика выпуска и сборщика помощника одна");
      ok(dist.HELPER_ZIPS.every(function(n){
        const f = dist.helperFiles(n);
        return f.join("|") === f.slice().sort().join("|") && f[f.length - 1] === dist.HELPER_EXE[n];
      }), "состав архива помощника — по алфавиту, исполняемый файл последним");
      eq(Object.keys(dist.HELPER_EXE), dist.HELPER_ZIPS, "исполняемый файл задан для каждого архива");
      const mk = function(name, version, exeVersion){
        const platform = name.slice("fs-helper-".length, -".zip".length);
        // состав архива — ровно тот, что проверяет readHelpers (helperFiles):
        // по алфавиту, исполняемый файл последним; в Windows-архиве — свой 7z
        return B.zipDeflate(dist.helperFiles(name).map(function(n){
          let data;
          if (n === dist.HELPER_EXE[name])
            data = Buffer.concat([Buffer.from("fake"), Buffer.from(dist.helperNeedle(exeVersion || version)), Buffer.alloc(5000)]);
          else if (n === "build-info.json")
            data = Buffer.from(JSON.stringify({ name: "you-market-helper", version: version, platform: platform, node: "v24.0.0" }) + "\n");
          else if (n === "7z.exe" || n === "7z.dll")
            data = Buffer.concat([Buffer.from("7z-фальшивка"), Buffer.alloc(2000)]);
          else if (n === "LICENSE-7zip.txt")
            data = Buffer.from("7-Zip license (LGPL)\n");
          else if (n === "LICENSE-nodejs.txt")
            data = Buffer.from("Node.js license\n");
          else if (n === "LICENSE.txt")
            data = Buffer.from("лицензия проекта\n");
          else
            data = Buffer.from("readme\n");
          return { name: n, data: data, mode: n === dist.HELPER_EXE[name] ? 0o100755 : 0o100644 };
        }));
      };
      const write = function(name, data){ fs.writeFileSync(path.join(dirH, name), data); };
      dist.HELPER_ZIPS.forEach(function(n){ write(n, mk(n, ver.version)); });
      // Android: установочный файл и его паспорт (сумма и размер — без Android SDK)
      const mkApk = function(version){
        const data = Buffer.concat([Buffer.from("PK-поддельный APK"), Buffer.alloc(60000)]);
        write(dist.HELPER_APK, data);
        write(dist.HELPER_APK_INFO, Buffer.from(JSON.stringify({ name: "you-market-helper-android", version: version, platform: "android",
          sha256: sha(data), size: data.length }) + "\n"));
      };
      mkApk(ver.version);
      const hv = dist.readHelpers(dirH, ver.version, true);
      eq(hv.map(function(h){ return h.name; }), dist.HELPER_ALL, "readHelpers: два архива и APK прочитаны и проверены");
      eq(hv.map(function(h){ return h.sha256; }), dist.HELPER_ALL.map(function(n){ return sha(fs.readFileSync(path.join(dirH, n))); }), "суммы файлов помощника = crypto");
      eq(hv.slice(0, 2).map(function(h){ return h.node; }), ["v24.0.0", "v24.0.0"], "из build-info.json читается версия Node внутри файла");
      const hb = dist.build({ helperDir: dirH, requireHelper: true });
      eq(Object.keys(hb.files), [dist.EXT_ZIP, dist.USERJS].concat(dist.HELPER_ZIPS).concat([dist.HELPER_APK]).concat([dist.SUMS, dist.LATEST]), "с помощником в выпуске семь файлов в фиксированном порядке");
      const hl = JSON.parse(hb.files[dist.LATEST].toString("utf8"));
      eq([hl.helper.version, hl.helper.minPageVersion], [ver.version, dist.HELPER_MIN_PAGE], "манифест: блок helper — версия выпуска и минимальная версия страницы");
      eq(Object.keys(hl.helper.files), dist.HELPER_ALL, "манифест: helper.files перечисляет архивы и APK");
      dist.HELPER_ALL.forEach(function(n){
        eq(hl.helper.files[n], { path: n, sha256: sha(hb.files[n]), size: hb.files[n].length }, "манифест: «" + n + "» — путь, сумма, размер");
      });
      const hsums = hb.files[dist.SUMS].toString("utf8").trim().split("\n");
      eq(hsums.map(function(l){ return l.slice(66); }), [dist.EXT_ZIP, dist.USERJS].concat(dist.HELPER_ALL).sort(), "файл сумм: пять строк по алфавиту");
      hsums.forEach(function(l){ ok(/^[0-9a-f]{64}  \S+$/.test(l), "строка сумм в формате coreutils", l); });
      fs.unlinkSync(path.join(dirH, dist.HELPER_ZIPS[1]));
      ok(/не все файлы помощника/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "не хватает одного архива → выпуск не собран");
      write(dist.HELPER_ZIPS[1], mk(dist.HELPER_ZIPS[1], ver.version));
      fs.unlinkSync(path.join(dirH, dist.HELPER_APK));
      ok(/не все файлы помощника/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "нет APK Android → выпуск не собран (помощник выходит всеми системами сразу)");
      mkApk(ver.version);
      ok(/нет файлов помощника/.test(failsWith(function(){ dist.build({ helperDir: dirC, requireHelper: true }); })), "--require-helper без файлов помощника → выпуск не собран");
      eq(dist.build({ helperDir: dirC }).helpers, [], "без --require-helper пустая папка помощника — выпуск без помощника");
      write(dist.HELPER_ZIPS[1], mk(dist.HELPER_ZIPS[1], ver.version, "0.0.1"));
      ok(/нет номера версии/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "архив с исполняемым файлом другой версии → выпуск не собран");
      write(dist.HELPER_ZIPS[1], mk(dist.HELPER_ZIPS[1], "0.0.1"));
      ok(/build-info\.json говорит/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "build-info.json другой версии → выпуск не собран");
      write(dist.HELPER_ZIPS[1], mk(dist.HELPER_ZIPS[1], ver.version));
      mkApk("0.0.1");
      ok(/build-info-android\.json говорит/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "APK другой версии → выпуск не собран");
      mkApk(ver.version);
      const apkData = fs.readFileSync(path.join(dirH, dist.HELPER_APK));
      write(dist.HELPER_APK_INFO, Buffer.from(JSON.stringify({ name: "you-market-helper-android", version: ver.version, platform: "android",
        sha256: sha(apkData), size: apkData.length - 1 }) + "\n"));
      ok(/сумма или размер/.test(failsWith(function(){ dist.build({ helperDir: dirH, requireHelper: true }); })), "паспорт APK не совпадает с файлом → выпуск не собран");
      mkApk(ver.version);
      eq(dist.build({ helperDir: dirH, requireHelper: true }).helpers.length, 3, "возвращённый APK снимает отказ");

      let hr = raw(["--out", dirA, "--helper-dir", dirH, "--require-helper"]);
      ok(hr.code === 0 && /помощник для Windows, Linux и Android/.test(hr.out), "командная строка: выпуск с помощником собран", hr.err.slice(0, 200));
      eq(fs.readdirSync(dirA).sort(), Object.keys(hb.files).sort(), "в папке семь файлов");
      hr = raw(["--check", "--out", dirA, "--helper-dir", dirH, "--require-helper"]);
      ok(hr.code === 0 && /7 файлов/.test(hr.out) && /помощник: 3/.test(hr.out), "командная строка: --check с помощником совпадает", hr.out + hr.err);
      hr = raw(["--check", "--out", dirA, "--helper-dir", dirC]);
      ok(hr.code === 1, "командная строка: --check без файлов помощника видит расхождение (в папке они есть)", "код " + hr.code);
      hr = raw(["--helper-dir"]);
      ok(hr.code === 2, "--helper-dir без папки → код 2", "код " + hr.code);
      hr = raw(["--out", dirA, "--helper-dir", dirH, "--require-helper"]);
      const hnotes = runNotes(["--tag", "v" + ver.version, "--dist", dirA]);
      ok(hnotes.code === 0, "заметки о выпуске с помощником собираются", hnotes.err.slice(0, 200));
      ok(hnotes.out.indexOf("### Локальный помощник — Windows, Linux") > 0 && hnotes.out.indexOf(dist.HELPER_ZIPS[0]) > 0, "в заметках есть установка помощника и его архивы");
      ok(hnotes.out.indexOf("### Локальный помощник — Android") > 0 && hnotes.out.indexOf(dist.HELPER_APK) > 0, "в заметках есть установка помощника на Android и APK");
      ok(hnotes.out.indexOf("gh attestation verify " + dist.HELPER_ZIPS[0]) > 0, "в заметках есть проверка аттестата архива помощника");
      ok(hnotes.out.indexOf("gh attestation verify " + dist.HELPER_APK) > 0, "в заметках есть проверка аттестата APK");
      eq(hnotes.out.split("\n").filter(function(l){ return /^\| \[/.test(l); }).length, 7, "таблица файлов с помощником: 7 строк");
      hb.files[dist.SUMS].toString("utf8").trim().split("\n").forEach(function(line){
        ok(hnotes.out.indexOf(line) >= 0, "в заметках строка сумм помощника: " + line.slice(0, 16) + "…");
      });
    } finally { rmrf(dirH); }

    console.log("заметки о выпуске");
    const tag = "v" + ver.version;
    const body = runNotes(["--tag", tag, "--dist", dirB]);
    ok(body.code === 0, "тело заметок: код 0", body.err.trim().slice(0, 200));
    ok(body.out.indexOf("## Что изменилось") > 0, "в заметках есть раздел «Что изменилось»");
    [ "## Установка", "«Загрузить распакованное расширение»", "## Проверка файлов", "sha256sum -c SHA256SUMS.txt",
      "gh attestation verify " + dist.EXT_ZIP + " --repo " + versions.REPO, "## Файлы", "## Суммы SHA-256" ].forEach(function(s){
      ok(body.out.indexOf(s) >= 0, "в заметках есть: " + s.slice(0, 60));
    });
    built.files[dist.SUMS].toString("utf8").trim().split("\n").forEach(function(line){
      ok(body.out.indexOf(line) >= 0, "в заметках строка сумм: " + line.slice(0, 16) + "…");
    });
    ok(body.out.indexOf("undefined") < 0 && body.out.indexOf("NaN") < 0 && body.out.indexOf("null") < 0, "в заметках нет undefined / NaN / null");
    ok(body.out.split("\n").filter(function(l){ return /^\| \[/.test(l); }).length === 4, "таблица файлов: 4 строки");
    ok(body.out.indexOf("releases/download/" + tag + "/" + dist.USERJS) > 0, "ссылки на файлы ведут на эту метку");
    const title = runNotes(["--tag", tag, "--title", "--dist", dirB]);
    const heading = notes.changelogSection(fs.readFileSync(path.join(versions.ROOT, "CHANGELOG.md"), "utf8"), ver.version).heading;
    ok(title.code === 0 && title.out === heading + "\n", "заголовок = строка раздела CHANGELOG.md", JSON.stringify(title.out));
    r = runNotes(["--tag", "v9.9.9", "--dist", dirB]);
    ok(r.code === 1 && /не совпадает с version.json/.test(r.err), "чужая метка → код 1", r.err.trim().slice(0, 120));
    fs.writeFileSync(path.join(dirB, dist.USERJS), fs.readFileSync(path.join(dirB, dist.USERJS), "utf8") + "// лишняя строка\n");
    r = runNotes(["--tag", tag, "--dist", dirB]);
    ok(r.code === 1 && /не согласована/.test(r.err), "изменённый файл выпуска → заметки не собираются", r.err.trim().slice(0, 160));

    console.log("сверка версий");
    const real = checkVersions.check();
    eq(real.problems, [], "репозиторий согласован (это же проверяет конвейер)");
    const T = tmp("ym-ver-");
    try {
      const copies = ["apps/web/index.html", "apps/web/shuttle.js", "apps/web/channels.js", "apps/web/bridge-lib.js",
                      "apps/web/filter-search.user.js", "apps/ext/manifest.json", "apps/ext/manifest.firefox.json",
                      "apps/ext/bridge-lib.js", "apps/ext/serp_allow.js", "apps/ext/bg.js", "apps/ext/content-site.js",
                      "apps/ext/content-serp.js", "apps/helper-android/AndroidManifest.xml"];
      copies.forEach(function(rel){
        const to = path.join(T, rel);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(versions.ROOT, rel), to);
      });
      // остальные скрипты страницы — чтобы сверка видела их рядом со страницей
      fs.readdirSync(versions.WEB).filter(function(f){ return /\.js$/.test(f) && copies.indexOf("apps/web/" + f) < 0; }).forEach(function(f){
        fs.copyFileSync(path.join(versions.WEB, f), path.join(T, "apps", "web", f));
      });
      const F = {
        html: path.join(T, "apps/web/index.html"), userjs: path.join(T, "apps/web/filter-search.user.js"),
        manifest: path.join(T, "apps/ext/manifest.json"), manifestFirefox: path.join(T, "apps/ext/manifest.firefox.json"),
        androidManifest: path.join(T, "apps/helper-android/AndroidManifest.xml"),
        extLib: path.join(T, "apps/ext/bridge-lib.js"), core: path.join(T, "apps/web/core.js")
      };
      eq(checkVersions.check({ root: T, files: F }).problems, [], "копия дерева согласована");
      eq(checkVersions.check({ root: T, files: F, tag: "v" + ver.version }).problems, [], "метка = version.json");
      eq(checkVersions.check({ root: T, files: F, tag: "" }).problems, ["--tag передан без имени метки"], "метка без имени");
      const wrong = checkVersions.check({ root: T, files: F, tag: "v9.9.9" });
      eq(wrong.problems, ["метка «v9.9.9» не совпадает с version.json («" + ver.version + "»): выпуск остановлен"], "чужая метка останавливает выпуск");
      eq(checkVersions.check({ root: T, files: F, tag: "v" + ver.version.slice(0, -2) }).problems.length, 1, "метка не вида vX.Y.Z");
      const bumped = checkVersions.check({ root: T, files: F, version: { version: "9.9.9", format: 1 } });
      ok(bumped.problems.length >= 6, "новый номер без пересборки: замечания по каждому файлу (" + bumped.problems.length + ")");
      ["index.html", "filter-search.user.js", "manifest.json", "manifest.firefox.json", "AndroidManifest.xml"].forEach(function(f){
        ok(bumped.problems.some(function(p){ return p.indexOf(f) > 0; }), "…назван " + f);
      });
      fs.unlinkSync(path.join(T, "apps/web/shuttle.js"));
      ok(checkVersions.check({ root: T, files: F }).problems.some(function(p){ return /shuttle\.js.*не лежит рядом/.test(p); }),
         "скрипт страницы без файла замечен");
      fs.copyFileSync(path.join(versions.WEB, "shuttle.js"), path.join(T, "apps/web/shuttle.js"));
      eq(checkVersions.check({ root: T, files: F }).problems, [], "возвращённый файл снимает замечание");
      fs.appendFileSync(F.extLib, "// правка\n");
      ok(checkVersions.check({ root: T, files: F }).problems.some(function(p){ return /отличается от/.test(p); }),
         "копия моста в расширении отстала — замечено");
      fs.copyFileSync(path.join(versions.ROOT, "apps/ext/bridge-lib.js"), F.extLib);

      // статическая проверка расширения: манифесты против списка адресов
      console.log("манифесты расширения против списка адресов");
      const extIn = function(rel){ return path.join(T, "apps", "ext", rel); };
      const restore = function(rel, from){ fs.copyFileSync(from || path.join(versions.ROOT, "apps", "ext", rel), extIn(rel)); };
      const patch = function(file, from, to){ fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(from, to)); };
      const flagged = function(re){ return checkVersions.check({ root: T, files: F }).problems.some(re); };

      // Android-манифест: versionName и versionCode сверяются с version.json
      const wantCode = Number(ver.version.split(".")[0]) * 10000 + Number(ver.version.split(".")[1]) * 100 + Number(ver.version.split(".")[2]);
      patch(F.androidManifest, 'android:versionName="' + ver.version + '"', 'android:versionName="0.0.1"');
      ok(flagged(function(p){ return /AndroidManifest\.xml: android:versionName = «0\.0\.1»/.test(p); }),
         "чужой versionName в Android-манифесте замечен");
      fs.copyFileSync(path.join(versions.ROOT, "apps/helper-android/AndroidManifest.xml"), F.androidManifest);
      patch(F.androidManifest, 'android:versionCode="' + wantCode + '"', 'android:versionCode="1"');
      ok(flagged(function(p){ return /AndroidManifest\.xml: android:versionCode = 1, а должно быть/.test(p); }),
         "чужой versionCode в Android-манифесте замечен (X*10000+Y*100+Z)");
      fs.copyFileSync(path.join(versions.ROOT, "apps/helper-android/AndroidManifest.xml"), F.androidManifest);
      eq(checkVersions.check({ root: T, files: F }).problems, [], "возвращённый Android-манифест снимает замечания");
      ok(checkVersions.validPattern("https://www.google.com/search*") && checkVersions.validPattern("https://*.google.com/search*") &&
         checkVersions.validPattern("https://duckduckgo.com/?q=*"), "обычные шаблоны манифеста допустимы");
      ok(!checkVersions.validPattern("https://www.google.*/search*") && !checkVersions.validPattern("https://*google.com/search*") &&
         !checkVersions.validPattern("https://www.google.com:8080/search*"), "«*» внутри хоста и порт в шаблоне — недопустимы");
      ok(checkVersions.patternMatches("https://www.google.com/search*", "https://www.google.com/search?q=a&fsx=1") &&
         checkVersions.patternMatches("https://www.google.com/search*", "https://www.google.com/search"), "шаблон /search* покрывает путь и запрос");
      ok(!checkVersions.patternMatches("https://www.google.com/search*", "https://www.google.com/") &&
         !checkVersions.patternMatches("https://www.google.com/search*", "http://www.google.com/search?q=a") &&
         !checkVersions.patternMatches("https://www.google.com/search*", "https://www.google.co.uk/search?q=a"), "другой путь, схема или хост — не подходят");
      ok(checkVersions.patternMatches("https://duckduckgo.com/?q=*", "https://duckduckgo.com/?q=a&ia=web") &&
         !checkVersions.patternMatches("https://duckduckgo.com/?q=*", "https://duckduckgo.com/?ia=web"), "шаблон корня DuckDuckGo требует параметр q");
      ok(checkVersions.patternMatches("https://*.google.com/search*", "https://www.google.com/search?q=a") &&
         checkVersions.patternMatches("https://*.google.com/search*", "https://google.com/search?q=a") &&
         !checkVersions.patternMatches("https://*.google.com/search*", "https://notgoogle.com/search?q=a"), "«*.домен» — сам домен и поддомены");
      patch(F.manifest, '"https://www.google.de/search*"', '"https://www.google.*/search*"');
      ok(flagged(function(p){ return /www\.google\.\*\/search\*» недопустим/.test(p); }), "шаблон с «*» внутри хоста — замечен (Chromium не грузит такой манифест)");
      restore("manifest.json");
      patch(F.manifest, '"permissions": ["tabs", "storage"]', '"permissions": ["tabs"]');
      ok(flagged(function(p){ return /Chromium: нет разрешения storage/.test(p); }), "манифест без разрешения storage — замечен (список вкладок не переживёт засыпание фона)");
      restore("manifest.json");
      patch(F.manifestFirefox, '"permissions": ["tabs", "storage"]', '"permissions": ["storage"]');
      ok(flagged(function(p){ return /Firefox: нет разрешения tabs/.test(p); }), "манифест Firefox без разрешения tabs — замечен");
      restore("manifest.firefox.json");
      patch(extIn("serp_allow.js"), '"yandex.uz"]', '"yandex.uz", "yandex.com.ua"]');
      ok(flagged(function(p){ return /источник yandex\.com\.ua\/search есть в serp_allow\.js, но не покрыт/.test(p); }), "источник без шаблона в манифесте — замечен");
      restore("serp_allow.js");
      patch(F.manifest, '"https://www.bing.com/search*",', '');
      ok(flagged(function(p){ return /списки шаблонов выдач в манифестах Chromium и Firefox разные/.test(p); }), "разные списки шаблонов в двух манифестах — замечено");
      restore("manifest.json");
      patch(extIn("manifest.json"), '"https://www.bing.com/search*",', '');
      patch(F.manifestFirefox, '"https://www.bing.com/search*",', '');
      ok(flagged(function(p){ return /источник www\.bing\.com\/search есть в serp_allow\.js, но не покрыт/.test(p); }) &&
         flagged(function(p){ return /источник страницы «bing» не покрыт шаблоном/.test(p); }), "шаблон Bing убран — источник и адрес страницы замечены");
      restore("manifest.json"); restore("manifest.firefox.json");
      patch(extIn("manifest.json"), '"https://www.bing.com/search*",', '"https://example.com/search*",\n        "https://www.bing.com/search*",');
      ok(flagged(function(p){ return /шаблон «https:\/\/example\.com\/search\*» не соответствует списку/.test(p); }), "лишний шаблон вне списка адресов — замечен");
      restore("manifest.json");
      patch(extIn("bg.js"), 'importScripts("serp_allow.js")', '');
      ok(flagged(function(p){ return /bg\.js не подгружает serp_allow\.js/.test(p); }), "фон без importScripts(serp_allow.js) — замечен");
      restore("bg.js");
      patch(path.join(T, "apps/web/core.js"), "https://www.mojeek.com/search?q=", "https://www.mojeek.com/results?q=");
      ok(flagged(function(p){ return /источник страницы «mojeek» не проходит список serp_allow\.js/.test(p); }), "адрес источника страницы вне списка — замечен");
      fs.copyFileSync(path.join(versions.WEB, "core.js"), path.join(T, "apps/web/core.js"));
      fs.unlinkSync(extIn("content-serp.js"));
      ok(flagged(function(p){ return /файл «content-serp\.js», на который ссылается манифест, не лежит рядом/.test(p); }), "файл content-скрипта без файла — замечен");
      restore("content-serp.js");
      eq(checkVersions.check({ root: T, files: F }).problems, [], "возвращённые файлы снимают все замечания");
    } finally { rmrf(T); }
  } finally { rmrf(dirA); rmrf(dirB); rmrf(dirC); }

  console.log("читалка CHANGELOG");
  (function(){
    const text = ["# Журнал", "", "## v1.2.0 — новое", "", "строка А", "", "## v1.1.0 — старое", "строка Б", "## v1.1.01 — похожее", "строка В"].join("\n");
    eq(notes.changelogSection(text, "1.2.0"), { heading: "v1.2.0 — новое", body: "строка А" }, "раздел версии и только он");
    eq(notes.changelogSection(text, "1.1.0").body, "строка Б", "похожий номер (v1.1.01) не подтягивается");
    eq(notes.changelogSection(text, "1.1.01").body, "строка В", "последний раздел читается до конца файла");
    eq(notes.changelogSection(text, "9.9.9"), null, "нет раздела — null");
    eq(notes.human(176), "176 Б", "размер в байтах");
    eq(notes.human(35043), "34,2 КБ", "размер в килобайтах, запятая");
  })();

  console.log("");
  if (failedCount){ console.log("ПРОВАЛЕНО: " + failedCount); process.exit(1); }
  console.log("ВСЕ ТЕСТЫ ВЫПУСКА ЗЕЛЁНЫЕ (" + passedCount + " проверок)");
})().catch(function(e){
  console.error("тест выпуска упал с ошибкой: " + (e && e.stack || e));
  process.exit(1);
});
