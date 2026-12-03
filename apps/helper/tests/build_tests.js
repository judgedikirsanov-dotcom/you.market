// ============================================================================
// build_tests.js — тесты сборщика помощника (шаг 6): текст сборки и вшитые
// библиотеки, определение замка, архив со сжатием, лицензия Node.js, командная
// строка. Без postject и без сети — сам исполняемый файл проверяет sea_smoke.js.
//   node apps/helper/tests/build_tests.js → «ВСЕ ТЕСТЫ СБОРКИ ПОМОЩНИКА ЗЕЛЁНЫЕ»
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const net = require("net");
const http = require("http");
const { spawn, spawnSync } = require("child_process");
const H = require("../helper.js");
const B = require("../build.js");
const FN = require("./fake_net.js");
const FS = require("../../web/core.js");
const dist = require("../../../tools/make_release_dist.js");

const BUILD_JS = path.join(__dirname, "..", "build.js");
const ROOT = path.join(__dirname, "..", "..", "..");
const SITE = H.SITE_ORIGIN;
const Q = "горный велосипед 27,5";

var passed = 0, failed = 0, skipped = 0;
function ok(cond, name, extra){
  if (cond){ passed++; console.log("  ✓ " + name); }
  else { failed++; console.log("  ✗ " + name + (extra ? " — " + extra : "")); }
}
function eq(got, want, name){
  const g = JSON.stringify(got), w = JSON.stringify(want);
  ok(g === w, name, "получено " + g + ", ожидалось " + w);
}
const throws = function(fn, name, re){
  try { fn(); ok(false, name, "ошибки не было"); }
  catch (e){ ok(e instanceof B.BuildError && (!re || re.test(e.message)), name + " («" + e.message.slice(0, 80) + "»)"); }
};
function tmp(prefix){ return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rmrf(dir){ try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){} }
function run(args){
  const r = spawnSync(process.execPath, [BUILD_JS].concat(args), { encoding: "utf8", timeout: 120000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    const v = await fn();
    if (v) return v;
    await sleep(80);
  }
  return null;
}
function req(port, method, p, o){
  o = o || {};
  return new Promise((resolve, reject) => {
    const headers = { Host: "127.0.0.1:" + port };
    if (o.origin) headers.Origin = o.origin;
    if (o.type) headers["Content-Type"] = o.type;
    const body = o.body == null ? null : JSON.stringify(o.body);
    if (body != null) headers["Content-Length"] = Buffer.byteLength(body);
    const r = http.request({ host: "127.0.0.1", port: port, method: method, path: p, headers: headers, agent: false }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { data += d; });
      res.on("end", () => { let j = null; try { j = JSON.parse(data); } catch (e){} resolve({ status: res.statusCode, json: j, text: data }); });
    });
    r.on("error", reject);
    if (body != null) r.write(body);
    r.end();
  });
}
function freePort(){
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

(async function(){
  const ver = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;
  const T = tmp("ym-build-");
  try {
    console.log("текст сборки");
    const b = B.bundle(ver, SITE);
    ok(b.text.indexOf("/*__FS_BUILD__*/null/*__FS_END__*/") < 0, "маркер /*__FS_BUILD__*/null/*__FS_END__*/ заменён");
    eq(b.text.split("/*__FS_BUILD__*/").length - 1, 2, "маркер встречается дважды: упоминание в шапке и сам оператор");
    ok(b.text.indexOf(B.versionNeedle(ver)) > 0, "в тексте — объект сборки с именем и номером версии (" + B.versionNeedle(ver) + ")");
    eq(b.info, { name: "you-market-helper", version: ver, site: SITE, embedded: b.info.embedded }, "объект сборки: имя, версия, origin сайта, библиотеки");
    // LIB_FILES и UI_FILES пересекаются (библиотеки — и вкладкам, и странице):
    // вшивается один раз каждая
    const WANT_EMBED = H.LIB_FILES.concat(H.UI_FILES.filter(function(n){ return H.LIB_FILES.indexOf(n) < 0; }));
    eq(Object.keys(b.info.embedded), WANT_EMBED, "вшиваются библиотеки для вкладок и страница приложения (" + WANT_EMBED.length + " файлов)");
    WANT_EMBED.forEach(function(n){
      const file = n === "version.json" ? path.join(ROOT, "version.json") : path.join(ROOT, "apps", "web", n);
      ok(b.info.embedded[n] === fs.readFileSync(file, "utf8"), "вшитый «" + n + "» байт в байт файл " + path.relative(ROOT, file));
    });
    ok(b.text.length > fs.readFileSync(path.join(__dirname, "..", "helper.js"), "utf8").length, "текст сборки длиннее helper.js");
    ok(B.bundle("9.9.9", SITE).text.indexOf(B.versionNeedle("9.9.9")) > 0, "для другого номера объект сборки другой");
    const other = B.bundle("0.0.1", "https://example.invalid");
    ok(other.text.indexOf(B.versionNeedle(ver)) < 0 && other.text.indexOf('"site":"https://example.invalid"') > 0, "версия и origin сайта задаются аргументами");
    eq(B.versionNeedle("1.2.3"), '"name":"you-market-helper","version":"1.2.3"', "строка-метка версии");

    console.log("текст сборки работает без репозитория вокруг");
    const lone = tmp("ym-lone-");
    try {
      const bundleFile = path.join(lone, "helper.bundle.cjs");
      fs.writeFileSync(bundleFile, b.text);
      const chk = spawnSync(process.execPath, ["--check", bundleFile], { encoding: "utf8" });
      ok(chk.status === 0, "node --check: текст сборки — синтаксически верный скрипт", String(chk.stderr).slice(0, 200));
      const mod = require(bundleFile);
      eq([mod.BUILD_INFO.version, mod.BUILD_INFO.site], [ver, SITE], "внутри текста сборки версия и origin читаются из вшитого объекта, не с диска");
      const inj = mod.injectSource();
      ok(inj.indexOf("(function(){") === 0 && H.LIB_FILES.every(function(n){ return inj.indexOf(b.info.embedded[n].trim().slice(0, 200)) > 0; }),
         "внедряемый скрипт содержит все три библиотеки");
      const v = spawnSync(process.execPath, [bundleFile, "--version"], { encoding: "utf8", timeout: 20000 });
      ok(v.status === 0 && v.stdout.trim() === ver, "node helper.bundle.cjs --version печатает версию", JSON.stringify([v.status, v.stdout, v.stderr]));
      const port = await freePort();
      const proc = spawn(process.execPath, [bundleFile, "--no-browser", "--no-update", "--quiet", "--port", String(port), "--data-dir", path.join(lone, "data")],
                         { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      proc.stderr.on("data", (d) => { err += d.toString("utf8"); });
      try {
        const ping = await until(async () => { try { const r = await req(port, "GET", "/ping"); return r.status === 200 ? r.json : null; } catch (e){ return null; } }, 15000);
        ok(!!ping && ping.fsHelper === true && ping.v === ver, "HTTP API из текста сборки: /ping с версией " + ver, JSON.stringify(ping));
        const good = await req(port, "POST", "/search", { origin: SITE, type: "application/json", body: { sid: "lone1", q: Q, sources: [{ id: "yandex", url: FS.buildEngineUrl("yandex", Q) }] } });
        ok(good.status === 202, "адрес источника сверяется по вшитому bridge-lib.js (наш host принят)", good.text.slice(0, 200));
        const bad = await req(port, "POST", "/search", { origin: SITE, type: "application/json", body: { sid: "lone2", q: Q, sources: [{ id: "yandex", url: "https://example.com/search?q=" + encodeURIComponent(Q) }] } });
        ok(bad.status === 400 && /не принадлежит этому источнику/.test(bad.json && bad.json.error || ""), "чужой host отвергнут той же вшитой таблицей", bad.text.slice(0, 200));
      } finally { proc.kill("SIGTERM"); }
      ok(err.indexOf("ENOENT") < 0 && err.indexOf("Cannot find module") < 0, "в stderr нет попыток читать файлы репозитория", err.slice(0, 200));
    } finally { rmrf(lone); }

    console.log("замок для postject");
    const own = B.findFuse(process.execPath);
    ok(own === null || B.FUSES.indexOf(own) >= 0, "замок в process.execPath — один из известных или null («" + own + "»)");
    const withBlob = path.join(T, "fake-node");
    fs.writeFileSync(withBlob, Buffer.concat([Buffer.from("junk\0\0"), Buffer.from("NODE_SEA_BLOB_fce680ab2cc467b6e072b8b5df1996b2"), Buffer.from("tail")]));
    eq(B.findFuse(withBlob), "NODE_SEA_BLOB_fce680ab2cc467b6e072b8b5df1996b2", "прежний замок (NODE_SEA_BLOB_…) узнаётся");
    fs.writeFileSync(withBlob, Buffer.concat([Buffer.from("x"), Buffer.from("NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"), Buffer.from("y")]));
    eq(B.findFuse(withBlob), "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2", "новый замок (NODE_SEA_FUSE_…) узнаётся");
    fs.writeFileSync(withBlob, "node without sea");
    eq(B.findFuse(withBlob), null, "без замка — null");
    throws(function(){ B.findLicense(path.join(T, "no-such-LICENSE")); }, "несуществующий --license — ошибка сборки", /нет файла лицензии/);

    console.log("лицензия Node.js");
    const myLicense = path.join(T, "LICENSE");
    fs.writeFileSync(myLicense, "Node.js is licensed for use as follows.\n");
    eq(B.findLicense(myLicense), myLicense, "явный --license: путь возвращён");
    // отдельное дерево без LICENSE: у T/licence на уровень выше уже лежит файл из предыдущей проверки
    const bare = path.join(T, "bare-tree", "bin");
    fs.mkdirSync(bare, { recursive: true });
    throws(function(){ B.findLicense(undefined, { execPath: path.join(bare, "node"), systemPaths: [] }); }, "рядом с node лицензии нет и --license не задан — сборка останавливается", /не найдена лицензия Node\.js/);
    const near = path.join(T, "dist", "bin");
    fs.mkdirSync(near, { recursive: true });
    fs.writeFileSync(path.join(near, "node"), "fake");
    fs.writeFileSync(path.join(T, "dist", "LICENSE"), "Node.js — лицензия на уровень выше bin");
    eq(B.findLicense(undefined, { execPath: path.join(near, "node"), systemPaths: [] }), path.join(T, "dist", "LICENSE"), "лицензия на уровень выше исполняемого файла (архив nodejs.org)");
    fs.writeFileSync(path.join(near, "LICENSE"), "Node.js — лицензия рядом");
    eq(B.findLicense(undefined, { execPath: path.join(near, "node"), systemPaths: [] }), path.join(near, "LICENSE"), "лицензия в одной папке с исполняемым файлом (Windows)");
    let lic = null;
    try { lic = B.findLicense(undefined); }
    catch (e){ skipped++; console.log("  · лицензия Node.js на этой машине не нашлась: " + e.message.slice(0, 90)); }
    if (lic) ok(fs.existsSync(lic) && /Node\.js/.test(fs.readFileSync(lic, "utf8")), "на этой машине лицензия находится рядом с node («" + lic + "»)");

    console.log("архив со сжатием");
    const big = Buffer.alloc(400000);
    let seed = 12345;                                  // псевдослучайные 2-битные значения: deflate должен мять их сильнее половины
    for (let i = 0; i < big.length; i++){ seed = (Math.imul(seed, 1103515245) + 12345) | 0; big[i] = (seed >>> 16) & 3; }
    const files = [
      { name: "you-market-helper", data: big, mode: 0o100755 },
      { name: "README.txt", data: Buffer.from("привет\n", "utf8"), mode: 0o100644 }
    ];
    const z = B.zipDeflate(files);
    const read = dist.readZip(z);
    eq(read.entries.map(function(e){ return e.name; }), ["you-market-helper", "README.txt"], "записи в заданном порядке");
    eq(read.entries.map(function(e){ return e.method; }), [8, 8], "метод сжатия — deflate");
    ok(read.entries[0].data.equals(big) && read.entries[1].data.toString("utf8") === "привет\n", "после разжатия данные те же");
    eq(read.entries.map(function(e){ return e.crc; }), [zlib.crc32(big), zlib.crc32(Buffer.from("привет\n"))], "CRC-32 (zlib.crc32)");
    eq(read.entries.map(function(e){ return (e.attrs >>> 16) & 0o7777; }), [0o755, 0o644], "права Unix: исполняемый файл — 0755, остальные 0644");
    eq(read.entries.map(function(e){ return e.attrs >>> 16; }), [0o100755, 0o100644], "тип записи — обычный файл");
    ok(new Set(read.entries.map(function(e){ return e.date + "/" + e.time; })).size === 1, "у всех записей одна дата");
    ok(read.entries[0].csize < read.entries[0].usize / 2, "большой файл сжат (" + read.entries[0].csize + " из " + read.entries[0].usize + " байт)");
    ok(z.equals(B.zipDeflate(files)), "повторная упаковка даёт байт в байт тот же архив");
    if (!spawnSync("unzip", ["--version"], { stdio: "ignore" }).error){
      const zf = path.join(T, "t.zip");
      fs.writeFileSync(zf, z);
      const r = spawnSync("unzip", ["-tq", zf], { encoding: "utf8" });
      ok(r.status === 0 && /No errors detected/.test(r.stdout), "unzip -t: архив цел", (r.stdout + r.stderr).trim().slice(0, 160));
      const p = spawnSync("unzip", ["-p", zf, "README.txt"], { encoding: "utf8" });
      ok(p.status === 0 && p.stdout === "привет\n", "unzip -p читает запись");
    } else console.log("  · unzip не установлен — пропущено");

    console.log("имена и README архива");
    eq(B.ZIP_NAME, "fs-helper-" + ({ win32: "windows", darwin: "macos", linux: "linux" })[process.platform] + "-" + process.arch + ".zip", "имя архива: fs-helper-<система>-<архитектура>.zip");
    eq(B.EXE_NAME, process.platform === "win32" ? "you-market-helper.exe" : "you-market-helper", "имя исполняемого файла на этой системе");
    eq(B.ZIP_FILES.slice().sort(), B.ZIP_FILES, "состав архива перечислен по алфавиту: " + B.ZIP_FILES.join(", "));
    const rd = B.readmeText(ver, "v24.0.0");
    ok(rd.indexOf("версия " + ver) > 0 && rd.indexOf("v" + ver) > 0, "README архива называет версию " + ver);
    [ "you-market-helper", "127.0.0.1:8765", "окно приложения", "браузере", "без всплывающих окон",
      "you-market-helper-data", "7z.exe", "LICENSE-7zip.txt", "SmartScreen", "com.apple.quarantine",
      "LICENSE.txt", "LICENSE-nodejs.txt", "v24.0.0", "--help" ].forEach(function(s){
      ok(rd.indexOf(s) >= 0, "в README архива есть: " + s);
    });
    ok(!/undefined|NaN|TODO|XXX/.test(rd), "в README архива нет undefined / NaN / TODO");
    ok(rd.split("\n").every(function(l){ return l.length <= 80; }), "строки README не длиннее 80 знаков");

    console.log("командная строка");
    let r = run(["--help"]);
    ok(r.code === 0 && r.out.indexOf("--out") > 0 && r.out.indexOf("--smoke") > 0, "--help: код 0 и описание ключей");
    r = run(["--bogus"]);
    ok(r.code === 2 && /неизвестный ключ/.test(r.err), "неизвестный ключ → код 2");
    r = run(["--out"]);
    ok(r.code === 2, "--out без папки → код 2");
    r = run(["--bundle-only", "--out", T]);
    const bf = path.join(T, ".work", "helper.bundle.cjs");
    ok(r.code === 0 && /текст сборки готов/.test(r.out), "--bundle-only: код 0 и сообщение", (r.out + r.err).trim().slice(0, 200));
    ok(fs.existsSync(bf) && fs.readFileSync(bf, "utf8").indexOf(B.versionNeedle(ver)) > 0, "--bundle-only: файл .work/helper.bundle.cjs с вшитой версией");
    ok(!fs.existsSync(path.join(T, B.ZIP_NAME)), "--bundle-only не делает архив (postject не нужен)");
  } finally { rmrf(T); }

  console.log("");
  if (failed){ console.log("ПРОВАЛЕНО: " + failed); process.exit(1); }
  console.log("ВСЕ ТЕСТЫ СБОРКИ ПОМОЩНИКА ЗЕЛЁНЫЕ (" + passed + " проверок" + (skipped ? ", пропущено " + skipped : "") + ")");
})().catch(function(e){
  console.error("тест сборщика упал с ошибкой: " + (e && e.stack || e));
  process.exit(1);
});
