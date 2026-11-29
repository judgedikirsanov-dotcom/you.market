// ============================================================================
// check_versions.js — сверка версий: номер из version.json должен стоять во
// всех частях продукта, и нигде не должно остаться чужого номера. Заодно —
// статическая проверка расширения: манифесты против списка адресов
// serp_allow.js, адресов источников страницы (ENGINE_DEFS) и разрешений.
//   node tools/check_versions.js                    → «версии согласованы»
//   node tools/check_versions.js --tag vX.Y.Z       → метка релиза = version.json
// Расхождение → код 1: выпуск останавливается до сборки.
// Функцию check() вызывают сборщик выпуска (tools/make_release_dist.js) и
// тесты (tools/test_release_dist.js).
// ============================================================================
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const versions = require("./versions");

// --- шаблоны адресов манифеста (match patterns) ------------------------------
// Chromium: «*» в хосте допустима только целиком или как «*.» в начале —
// «https://www.google.*/search*» даёт Invalid host wildcard, и манифест не
// грузится целиком: расширение молчит, хотя стоит у пользователя
function parsePattern(p){
  return /^(https?|\*):\/\/(\*|(?:\*\.)?[\w-]+(?:\.[\w-]+)*)\/(.*)$/.exec(String(p));
}
function validPattern(p){
  const m = parsePattern(p);
  return !!m && (m[2] === "*" || m[2].indexOf("*") < 0 || m[2].indexOf("*.") === 0);
}

// адрес страницы подходит под шаблон — как в Chrome: схема, хост (без порта),
// путь вместе с запросом, без якоря
function patternMatches(pattern, url){
  const m = parsePattern(pattern);
  let u;
  try { u = new URL(url); } catch (e){ return false; }
  if (!m || !/^https?:$/.test(u.protocol)) return false;
  if (m[1] !== "*" && m[1] !== u.protocol.slice(0, -1)) return false;
  const host = u.hostname, bare = m[2].indexOf("*.") === 0 ? m[2].slice(2) : m[2];
  if (m[2] !== "*" && host !== bare && !(m[2] !== bare && host.endsWith("." + bare))) return false;
  const re = new RegExp("^/" + m[3].split("*").map(function(s){ return s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"); }).join(".*") + "$");
  return re.test(u.pathname + u.search);
}

// список адресов из исходника serp_allow.js — той копии, что поедет в архив.
// Без require: скрипт исполняется в пустом контексте, как в фоне расширения
function loadAllowlist(src){
  if (src == null) return null;
  const ctx = vm.createContext({ URL: URL });
  vm.runInContext(src, ctx, { filename: "serp_allow.js" });
  return { SERP_SITES: ctx.SERP_SITES, SITE_MATCH: ctx.SITE_MATCH, serpAllowed: ctx.serpAllowed };
}

// opts.chromium, opts.firefox — разобранные манифесты; opts.allow —
// loadAllowlist(); opts.bg — исходник bg.js; opts.files — { имя: исходник |
// null } файлов, на которые ссылаются манифесты; opts.engineUrls — [{ id, url }]
// адреса источников страницы или null. → список замечаний (пустой = порядок)
function manifestProblems(opts){
  const out = [], m = opts.chromium, mf = opts.firefox;
  if (!m || !mf) return ["манифест не читается"];
  const both = [["Chromium", m], ["Firefox", mf]];
  const list = function(x){ return Array.isArray(x) ? x : []; };
  if (m.manifest_version !== 3 || mf.manifest_version !== 3) out.push("manifest_version должен быть 3 в обоих манифестах");
  both.forEach(function(pair){
    const perms = list(pair[1].permissions);
    if (perms.indexOf("tabs") < 0) out.push(pair[0] + ": нет разрешения tabs — фон не увидит адрес вкладки-отправителя");
    if (perms.indexOf("storage") < 0)
      out.push(pair[0] + ": нет разрешения storage — chrome.storage.session недоступен, и список «своих» вкладок не переживёт засыпание service worker");
  });

  const withScripts = function(x, js){
    return list(x.content_scripts).filter(function(c){ return JSON.stringify(list(c.js)) === JSON.stringify(js); });
  };
  const site = {}, serp = {};
  both.forEach(function(pair){
    const s = withScripts(pair[1], ["content-site.js"]), r = withScripts(pair[1], ["bridge-lib.js", "content-serp.js"]);
    if (s.length !== 1) out.push(pair[0] + ": нужен один content-скрипт [content-site.js], найдено " + s.length);
    if (r.length !== 1) out.push(pair[0] + ": нужен один content-скрипт [bridge-lib.js, content-serp.js], найдено " + r.length);
    site[pair[0]] = s.length === 1 ? s[0] : null;
    serp[pair[0]] = r.length === 1 ? r[0] : null;
  });
  const allow = opts.allow;
  if (allow) [site.Chromium, site.Firefox].forEach(function(c){
    if (c && JSON.stringify(list(c.matches)) !== JSON.stringify([allow.SITE_MATCH]))
      out.push("шаблон страницы сайта [" + list(c.matches).join(", ") + "] не равен " + allow.SITE_MATCH + " — по нему фон ищет вкладки сайта");
  });
  const patterns = serp.Chromium ? list(serp.Chromium.matches) : serp.Firefox ? list(serp.Firefox.matches) : [];
  patterns.forEach(function(p){
    if (!validPattern(p)) out.push("шаблон «" + p + "» недопустим: «*» в хосте только целиком или «*.» в начале — иначе Chromium не грузит манифест");
  });
  if (serp.Chromium && serp.Firefox && JSON.stringify(list(serp.Chromium.matches)) !== JSON.stringify(list(serp.Firefox.matches)))
    out.push("списки шаблонов выдач в манифестах Chromium и Firefox разные");
  if (!m.background || m.background.service_worker !== "bg.js") out.push("Chromium: background.service_worker должен быть bg.js");
  const ff = mf.background && list(mf.background.scripts);
  if (!ff || !ff.length || ff[0] !== "serp_allow.js" || ff.indexOf("bg.js") < 0)
    out.push("Firefox: background.scripts — serp_allow.js первым, затем bg.js");
  if (opts.bg == null) out.push("bg.js не лежит рядом с манифестом");
  else if (opts.bg.indexOf('importScripts("serp_allow.js")') < 0) out.push("bg.js не подгружает serp_allow.js — в Chrome список адресов не попадёт в фон");
  Object.keys(opts.files || {}).forEach(function(name){
    if (opts.files[name] == null) out.push("файл «" + name + "», на который ссылается манифест, не лежит рядом с ним");
  });
  if (!allow) out.push("serp_allow.js не лежит рядом с манифестом");
  else {
    allow.SERP_SITES.forEach(function(r){
      r.hosts.forEach(function(h){
        if (!patterns.some(function(p){ return patternMatches(p, "https://" + h + r.path + "?" + r.param + "=q"); }))
          out.push("источник " + h + r.path + " есть в serp_allow.js, но не покрыт шаблоном манифеста — вкладка откроется, а отчёта не будет");
      });
    });
    patterns.forEach(function(p){
      const parts = parsePattern(p);
      if (!parts) return;
      const here = ("/" + parts[3]).replace(/\*.*/, "").replace(/\?.*/, "") || "/";
      if (!allow.SERP_SITES.some(function(r){ return r.hosts.indexOf(parts[2]) >= 0 && r.path === here; }))
        out.push("шаблон «" + p + "» не соответствует списку serp_allow.js — расширение читало бы страницу, которую само не открывает");
    });
  }
  if (opts.engineUrls === null) out.push("core.js страницы не читается — адреса источников не сверены");
  (opts.engineUrls || []).forEach(function(e){
    if (allow && !allow.serpAllowed(e.url)) out.push("источник страницы «" + e.id + "» не проходит список serp_allow.js — расширение его не откроет");
    else if (!patterns.some(function(p){ return patternMatches(p, e.url); }))
      out.push("источник страницы «" + e.id + "» не покрыт шаблоном манифеста — вкладка откроется, а отчёта не будет");
  });
  return out;
}

// адреса источников страницы так, как их открывает канал расширения (с маркером fsx=1);
// модуль читается заново — сверку запускают и после правки файла
function engineUrls(file){
  let core;
  try { delete require.cache[require.resolve(file)]; core = require(file); } catch (e){ return null; }
  return (core.ENGINE_DEFS || []).map(function(d){ return { id: d.id, url: d.url("проверка") + "&fsx=1" }; });
}

// opts.version  — { version, format } вместо чтения version.json (тесты)
// opts.files    — карта путей вместо файлов репозитория (тесты); расширение
//                 читается из папки манифеста Chromium (F.manifest)
// opts.root     — от чего считать относительные пути в сообщениях
// opts.tag      — имя метки релиза или null (метку не сверяем)
const EXT = path.join(versions.ROOT, "apps", "ext");
function check(opts){
  opts = opts || {};
  const tag = (opts.tag === undefined || opts.tag === null) ? null : String(opts.tag);
  const F = opts.files || Object.assign(
    { extLib: path.join(EXT, "bridge-lib.js"), core: path.join(versions.WEB, "core.js") }, versions.FILES);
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

  // 2. пользовательский скрипт: @version и @require нашего сайта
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

  // 3. оба манифеста расширения: номер версии; разрешения, content-скрипты
  //    против списка адресов serp_allow.js, фон и адреса источников страницы
  const parsed = {};
  [[F.manifest, "Chromium"], [F.manifestFirefox, "Firefox"]].forEach(function(pair){
    let m;
    try { m = JSON.parse(read(pair[0])); }
    catch (e){ problems.push(rel(pair[0]) + ": не читается как JSON — " + e.message); return; }
    parsed[pair[1]] = m;
    if (m.version !== v) problems.push(rel(pair[0]) + ": version = «" + m.version + "», а должно быть " + v + " " + fix);
  });
  if (parsed.Chromium && parsed.Firefox){
    const extDir = path.dirname(F.manifest);
    const near = function(name){ const f = path.join(extDir, name); return fs.existsSync(f) ? read(f) : null; };
    manifestProblems({
      chromium: parsed.Chromium, firefox: parsed.Firefox,
      allow: loadAllowlist(near("serp_allow.js")), bg: near("bg.js"),
      files: { "content-site.js": near("content-site.js"), "content-serp.js": near("content-serp.js"), "bridge-lib.js": near("bridge-lib.js") },
      engineUrls: engineUrls(F.core)
    }).forEach(function(p){ problems.push(rel(F.manifest) + ": " + p); });
  }

  // 4. библиотека моста в расширении — та же, что на сайте: расширение собирает
  //    выдачу тем же кодом, что букмарклет и скрипт, и копия не должна отставать
  if (fs.existsSync(F.extLib) && read(F.extLib) !== read(path.join(path.dirname(F.html), "bridge-lib.js")))
    problems.push(rel(F.extLib) + " отличается от " + rel(path.join(path.dirname(F.html), "bridge-lib.js")) +
                  " — исправление: cp apps/web/bridge-lib.js apps/ext/bridge-lib.js");

  // 4bis. манифест Android-помощника: versionName = версии репозитория,
  //      versionCode = номеру из неё (X.Y.Z → X*10000+Y*100+Z)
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

  // 5. метка релиза: vX.Y.Z — ровно номер из version.json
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
  console.log("версии согласованы: " + res.version + " (format " + res.format + ") — страница, скрипт, манифесты расширения, Android-манифест" +
              (res.tag !== null ? ", метка " + res.tag : "") + ", расширение сверено со списком адресов");
}

module.exports = { check: check, manifestProblems: manifestProblems, loadAllowlist: loadAllowlist,
                   validPattern: validPattern, patternMatches: patternMatches };
