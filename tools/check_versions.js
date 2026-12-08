// ============================================================================
// check_versions.js — сверка версий: номер из version.json должен стоять во
// всех частях продукта, и нигде не должно остаться чужого номера.
//   node tools/check_versions.js                    → «версии согласованы»
//   node tools/check_versions.js --tag vX.Y.Z       → метка релиза = version.json
// Расхождение → код 1: выпуск останавливается до сборки.
// Функцию check() вызывают сборщик выпуска (tools/make_release_dist.js) и
// тесты (tools/test_release_dist.js).
// С 3.16 расширения в продукте нет (канал — приложение и «Шаттл»): сверяются
// страница, пользовательский скрипт (оба — канал «Шаттл») и Android-манифест.
// ============================================================================
const fs = require("fs");
const path = require("path");
const versions = require("./versions");

function check(opts){
  opts = opts || {};
  const tag = (opts.tag === undefined || opts.tag === null) ? null : String(opts.tag);
  const F = opts.files || versions.FILES;
  const rel = function(abs){ return path.relative(opts.root || versions.ROOT, abs); };
  const problems = [];
  const read = function(f){ return fs.readFileSync(f, "utf8"); };

  let ver;
  try { ver = opts.version || versions.readVersion(); }
  catch (e){ return { problems: [e.message], version: "", format: 0, tag: tag }; }
  const v = ver.version;
  const fix = "— исправление: node tools/build_bookmarklet.js";

  // 1. страница: у каждого локального скрипта ?v=<версия>, метка = версия,
  //    файл скрипта лежит рядом со страницей (иначе публикация отдаст 404)
  const html = read(F.html);
  if (versions.stampHtml(html, v) !== html) problems.push(rel(F.html) + ": адреса библиотек (?v=) или метка you-market-version не равны " + v + " " + fix);
  const scripts = (html.match(/<script\s+src="[^"]*/g) || []).map(function(s){ return s.replace(/<script\s+src="/, ""); });
  scripts.forEach(function(src){
    if (!/^[\w.-]+\.[a-z]+\?v=.+$/.test(src)) problems.push(rel(F.html) + ": у скрипта «" + src + "» нет номера версии (?v=)" + " " + fix);
    else if (!src.endsWith(".js?v=" + v)) problems.push(rel(F.html) + ": «" + src + "» — чужой номер версии" + " " + fix);
    const file = src.split("?")[0];
    if (!fs.existsSync(path.join(path.dirname(F.html), file)))
      problems.push(rel(F.html) + ": скрипт «" + file + "» не лежит рядом со страницей");
  });
  const meta = /<meta\s+name="you-market-version"\s+content="([^"]*)"/.exec(html);
  if (!meta) problems.push(rel(F.html) + ": нет метки you-market-version " + fix);
  else if (meta[1] !== v) problems.push(rel(F.html) + ": метка you-market-version = «" + meta[1] + "», а должно быть " + v + " " + fix);

  // 2. пользовательский скрипт (канал «Шаттл», живёт на сайте): @version и
  //    @require нашего сайта — старые установки продолжают обновляться
  const userjs = read(F.userjs);
  if (versions.stampUserjs(userjs, v) !== userjs) problems.push(rel(F.userjs) + ": @version или @require не равны " + v + " " + fix);
  const at = /^\/\/\s*@version\s+(\S+)/m.exec(userjs);
  if (!at) problems.push(rel(F.userjs) + ": нет поля @version " + fix);
  else if (at[1] !== v) problems.push(rel(F.userjs) + ": @version = «" + at[1] + "», а должно быть " + v + " " + fix);
  (userjs.match(/^\/\/\s*@require\s+\S+/gm) || []).forEach(function(line){
    const url = line.replace(/^\/\/\s*@require\s+/, "");
    if (url.indexOf(versions.SITE) !== 0) return;             // чужая библиотека
    const q = /[?&]v=([^&]*)/.exec(url);
    if (!q || q[1] !== v) problems.push(rel(F.userjs) + ": @require «" + url + "» — чужой номер версии " + fix);
  });

  // 3. манифест Android-помощника: versionName = версии репозитория,
  //    versionCode = номеру из неё (X.Y.Z → X*10000+Y*100+Z)
  if (fs.existsSync(F.androidManifest)){
    const am = read(F.androidManifest);
    const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v));
    const wantCode = m ? Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]) : null;
    const vn = /android:versionName="([^"]*)"/.exec(am);
    const vc = /android:versionCode="(\d+)"/.exec(am);
    if (!vn) problems.push(rel(F.androidManifest) + ": нет android:versionName");
    else if (vn[1] !== v) problems.push(rel(F.androidManifest) + ": android:versionName = «" + vn[1] + "», а должно быть " + v);
    if (!vc) problems.push(rel(F.androidManifest) + ": нет android:versionCode");
    else if (Number(vc[1]) !== wantCode) problems.push(rel(F.androidManifest) + ": android:versionCode = " + vc[1] + ", а должно быть " + wantCode + " (X*10000+Y*100+Z из версии " + v + ")");
  }

  // 4. метка релиза: vX.Y.Z — ровно номер из version.json
  if (tag !== null){
    if (!tag) problems.push("--tag передан без имени метки");
    else if (!versions.VERSION_RE.test(tag.replace(/^v/, ""))) problems.push("метка «" + tag + "» не вида vX.Y.Z");
    else if (tag !== "v" + v) problems.push("метка «" + tag + "» не совпадает с version.json («" + v + "»): выпуск остановлен");
  }

  return { problems: problems, version: v, format: ver.format, tag: tag };
}

if (require.main === module){
  const ti = process.argv.indexOf("--tag");
  const res = check({ tag: ti >= 0 ? (process.argv[ti + 1] || "") : null });
  if (res.problems.length){
    res.problems.forEach(function(p){ console.error("✗ " + p); });
    console.error("СВЕРКА ВЕРСИЙ НЕ ПРОЙДЕНА: " + res.problems.length);
    process.exit(1);
  }
  console.log("версии согласованы: " + res.version + " (format " + res.format + ") — страница, скрипт, Android-манифест" +
              (res.tag !== null ? ", метка " + res.tag : ""));
}

module.exports = { check: check };
