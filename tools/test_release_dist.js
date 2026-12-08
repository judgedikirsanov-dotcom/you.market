// ============================================================================
// test_release_dist.js — тесты выпуска (шаг 5): папка dist/ с архивами
// помощника, суммы SHA-256, манифест latest.json, воспроизводимость сборки,
// сверка версий и заметки о выпуске. С 3.16 расширения и скрипта в выпуске
// нет — канал приложения. Сеть не нужна.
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
    // без файлов помощника выпуск пуст: только манифест и (пустой) файл сумм
    eq(Object.keys(built.files), [dist.SUMS, dist.LATEST], "два файла в фиксированном порядке (суммы, манифест)");
    eq(built.files[dist.SUMS].toString("utf8"), "", "без помощника файл сумм пуст");
    const latest = JSON.parse(built.files[dist.LATEST].toString("utf8"));
    eq([latest.version, latest.format, latest.minPageVersion],
       [ver.version, ver.format, dist.FORMAT_MIN_PAGE[ver.format]], "манифест: версия, формат, минимальная версия страницы");
    ok(!("files" in latest), "манифест без расширения и скрипта: блока files нет");
    eq(latest.sha256sums, dist.SUMS, "манифест называет файл сумм");
    ok(built.files[dist.LATEST].toString("utf8").endsWith("}\n"), "манифест — JSON с переводом строки в конце");
    ok(built.files[dist.LATEST].toString("utf8").indexOf("{\n  \"version\"") === 0, "манифест читаем: отступ 2 пробела");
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
    eq(fs.readdirSync(dirA).sort(), [dist.SUMS, dist.LATEST].sort(), "в папке ровно два файла");
    ok(fs.readFileSync(path.join(dirA, dist.LATEST)).equals(built.files[dist.LATEST]), "манифест на диске = манифест в памяти");
    r = run(["--check", "--out", dirA]);
    ok(r.code === 0, "--check на свежей папке: код 0", r.err.trim().slice(0, 160));

    // вторая сборка двумя секундами позже: у записей фиксированная дата, архив тот же
    await sleep(2100);
    r = run(["--out", dirB]);
    ok(r.code === 0, "вторая сборка в другую папку: код 0", r.err.trim().slice(0, 160));
    [dist.SUMS, dist.LATEST].forEach(function(n){
      ok(fs.readFileSync(path.join(dirA, n)).equals(fs.readFileSync(path.join(dirB, n))), "через 2 секунды «" + n + "» байт в байт");
    });

    const sumsFile = path.join(dirA, dist.SUMS);
    fs.writeFileSync(sumsFile, fs.readFileSync(sumsFile, "utf8") + "0000000000000000000000000000000000000000000000000000000000000000  лишний.txt\n");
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
      eq(Object.keys(hb.files), dist.HELPER_ZIPS.concat([dist.HELPER_APK]).concat([dist.SUMS, dist.LATEST]), "с помощником в выпуске пять файлов в фиксированном порядке");
      const hl = JSON.parse(hb.files[dist.LATEST].toString("utf8"));
      eq([hl.helper.version, hl.helper.minPageVersion], [ver.version, dist.HELPER_MIN_PAGE], "манифест: блок helper — версия выпуска и минимальная версия страницы");
      eq(Object.keys(hl.helper.files), dist.HELPER_ALL, "манифест: helper.files перечисляет архивы и APK");
      dist.HELPER_ALL.forEach(function(n){
        eq(hl.helper.files[n], { path: n, sha256: sha(hb.files[n]), size: hb.files[n].length }, "манифест: «" + n + "» — путь, сумма, размер");
      });
      const hsums = hb.files[dist.SUMS].toString("utf8").trim().split("\n");
      eq(hsums.map(function(l){ return l.slice(66); }), dist.HELPER_ALL.slice().sort(), "файл сумм: три строки по алфавиту (только помощник)");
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
      eq(fs.readdirSync(dirA).sort(), Object.keys(hb.files).sort(), "в папке пять файлов");
      hr = raw(["--check", "--out", dirA, "--helper-dir", dirH, "--require-helper"]);
      ok(hr.code === 0 && /5 файлов/.test(hr.out) && /помощник: 3/.test(hr.out), "командная строка: --check с помощником совпадает", hr.out + hr.err);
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
      eq(hnotes.out.split("\n").filter(function(l){ return /^\| \[/.test(l); }).length, 5, "таблица файлов с помощником: 5 строк");
      hb.files[dist.SUMS].toString("utf8").trim().split("\n").forEach(function(line){
        ok(hnotes.out.indexOf(line) >= 0, "в заметках строка сумм помощника: " + line.slice(0, 16) + "…");
      });
    } finally { rmrf(dirH); }

    console.log("заметки о выпуске");
    const tag = "v" + ver.version;
    const body = runNotes(["--tag", tag, "--dist", dirB]);
    ok(body.code === 0, "тело заметок: код 0", body.err.trim().slice(0, 200));
    ok(body.out.indexOf("## Что изменилось") > 0, "в заметках есть раздел «Что изменилось»");
    [ "## Установка", "## Проверка файлов", "sha256sum -c SHA256SUMS.txt",
      "## Файлы", "## Суммы SHA-256" ].forEach(function(s){
      ok(body.out.indexOf(s) >= 0, "в заметках есть: " + s.slice(0, 60));
    });
    ok(["распакованное", "Violentmonkey", "filter-search-ext", "filter-search.user.js"].every(function(w){
      return body.out.indexOf(w) < 0;
    }), "в заметках нет инструкций по установке расширения и скрипта");
    built.files[dist.SUMS].toString("utf8").trim().split("\n").forEach(function(line){
      ok(body.out.indexOf(line) >= 0, "в заметках строка сумм: " + line.slice(0, 16) + "…");
    });
    ok(body.out.indexOf("undefined") < 0 && body.out.indexOf("NaN") < 0 && body.out.indexOf("null") < 0, "в заметках нет undefined / NaN / null");
    ok(body.out.split("\n").filter(function(l){ return /^\| \[/.test(l); }).length === 2, "таблица файлов без помощника: 2 строки (суммы, манифест)");
    const title = runNotes(["--tag", tag, "--title", "--dist", dirB]);
    const heading = notes.changelogSection(fs.readFileSync(path.join(versions.ROOT, "CHANGELOG.md"), "utf8"), ver.version).heading;
    ok(title.code === 0 && title.out === heading + "\n", "заголовок = строка раздела CHANGELOG.md", JSON.stringify(title.out));
    r = runNotes(["--tag", "v9.9.9", "--dist", dirB]);
    ok(r.code === 1 && /не совпадает с version.json/.test(r.err), "чужая метка → код 1", r.err.trim().slice(0, 120));
    fs.writeFileSync(path.join(dirB, dist.LATEST), fs.readFileSync(path.join(dirB, dist.LATEST), "utf8") + "\n// лишняя строка");
    r = runNotes(["--tag", tag, "--dist", dirB]);
    ok(r.code === 1, "изменённый манифест → заметки не собираются", r.err.trim().slice(0, 160));

    console.log("сверка версий");
    const real = checkVersions.check();
    eq(real.problems, [], "репозиторий согласован (это же проверяет конвейер)");
    const T = tmp("ym-ver-");
    try {
      const copies = ["apps/web/index.html", "apps/web/shuttle.js", "apps/web/channels.js", "apps/web/bridge-lib.js",
                      "apps/web/filter-search.user.js", "apps/helper-android/AndroidManifest.xml"];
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
        androidManifest: path.join(T, "apps/helper-android/AndroidManifest.xml")
      };
      eq(checkVersions.check({ root: T, files: F }).problems, [], "копия дерева согласована");
      eq(checkVersions.check({ root: T, files: F, tag: "v" + ver.version }).problems, [], "метка = version.json");
      eq(checkVersions.check({ root: T, files: F, tag: "" }).problems, ["--tag передан без имени метки"], "метка без имени");
      const wrong = checkVersions.check({ root: T, files: F, tag: "v9.9.9" });
      eq(wrong.problems, ["метка «v9.9.9» не совпадает с version.json («" + ver.version + "»): выпуск остановлен"], "чужая метка останавливает выпуск");
      eq(checkVersions.check({ root: T, files: F, tag: "v" + ver.version.slice(0, -2) }).problems.length, 1, "метка не вида vX.Y.Z");
      const bumped = checkVersions.check({ root: T, files: F, version: { version: "9.9.9", format: 1 } });
      ok(bumped.problems.length >= 4, "новый номер без пересборки: замечания по каждому файлу (" + bumped.problems.length + ")");
      ["index.html", "filter-search.user.js", "AndroidManifest.xml"].forEach(function(f){
        ok(bumped.problems.some(function(p){ return p.indexOf(f) > 0; }), "…назван " + f);
      });
      fs.unlinkSync(path.join(T, "apps/web/shuttle.js"));
      ok(checkVersions.check({ root: T, files: F }).problems.some(function(p){ return /shuttle\.js.*не лежит рядом/.test(p); }),
         "скрипт страницы без файла замечен");
      fs.copyFileSync(path.join(versions.WEB, "shuttle.js"), path.join(T, "apps/web/shuttle.js"));
      eq(checkVersions.check({ root: T, files: F }).problems, [], "возвращённый файл снимает замечание");
      // Android-манифест: versionName и versionCode сверяются с version.json
      const patch = function(file, from, to){ fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(from, to)); };
      const flagged = function(re){ return checkVersions.check({ root: T, files: F }).problems.some(re); };
      const wantCode = Number(ver.version.split(".")[0]) * 10000 + Number(ver.version.split(".")[1]) * 100 + Number(ver.version.split(".")[2]);
      patch(F.androidManifest, 'android:versionName="' + ver.version + '"', 'android:versionName="0.0.1"');
      ok(flagged(function(p){ return /AndroidManifest\.xml: android:versionName = «0\.0\.1»/.test(p); }),
         "чужой versionName в Android-манифесте замечен");
      fs.copyFileSync(path.join(versions.ROOT, "apps/helper-android/AndroidManifest.xml"), F.androidManifest);
      patch(F.androidManifest, 'android:versionCode="' + wantCode + '"', 'android:versionCode="1"');
      ok(flagged(function(p){ return /AndroidManifest\.xml: android:versionCode = 1, а должно быть/.test(p); }),
         "чужой versionCode в Android-манифесте замечен (X*10000+Y*100+Z)");
      fs.copyFileSync(path.join(versions.ROOT, "apps/helper-android/AndroidManifest.xml"), F.androidManifest);
      eq(checkVersions.check({ root: T, files: F }).problems, [], "возвращённый Android-манифест снимает все замечания");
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
