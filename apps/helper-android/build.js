#!/usr/bin/env node
// ============================================================================
// build.js — сборка помощника для Android в один файл fs-helper-android.apk
// (шаг 6 дорожной карты на мобильных: автономный установочный файл, для
// установки ничего сверх самого файла не нужно).
//
//   node apps/helper-android/build.js --sdk ПАПКА                     → build/fs-helper-android.apk
//   node apps/helper-android/build.js --sdk ПАПКА --out ПАПКА          → собрать в другую папку
//   node apps/helper-android/build.js --sdk ПАПКА --keystore ФАЙЛ --ks-pass ПАРОЛЬ
//                                        → подписать своим ключом (обновления встанут поверх)
//   node apps/helper-android/build.js --sdk ПАПКА --smoke              → после сборки прогнать тесты файла
//   node apps/helper-android/build.js --sdk ПАПКА --log ФАЙЛ           → журнал сборки в файл
//                                        (артефакт сценария release — причину сбоя видно без входа в GitHub)
//
// Как это устроено (без Gradle и без зависимостей — как весь проект):
//   1. assets: три библиотеки страницы (apps/web: filter-core, core, bridge-lib)
//      и version.json — та же функция сбора, что в закладке и расширении;
//   2. компиляция Java: javac, а если в системе только JRE — ecj (FS_ECJ_JAR);
//      класс-путь — android.jar платформы;
//   3. классы → один classes.dex (d8 из build-tools);
//   4. пакет: aapt2 собирает манифест, ресурсы и assets в базовый APK,
//      classes.dex дописывается внутрь, файл выравнивается (zipalign);
//   5. подпись apksigner (v1+v2): без подписи Android не ставит файл.
//      Если ключ не передан — ключ сборки создаётся на месте и живёт одну
//      сборку: обновиться поверх такой подписи нельзя, приложение ставится
//      только с нуля. Свой ключ — --keystore/--ks-pass (инструкция в README).
//
//   --smoke прогоняет apps/helper-android/tests/android_tests.js с этим SDK.
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const ANDROID = path.join(ROOT, "apps", "helper-android");
const SRC = path.join(ANDROID, "src", "io", "github", "judgedikirsanovdotcom", "youmarket");
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8"));
const VERSION_CODE = majorMinorPatch(VERSION.version);
const LIBS = ["filter-core.js", "core.js", "bridge-lib.js"];
// страница приложения (её раздаёт HelperCore и показывает WebView): те же файлы,
// что и в настольном помощнике (apps/helper/helper.js, UI_FILES)
const UI_FILES = ["index.html", "privacy.html", "app.js", "bridge-lib.js", "filter-core.js", "core.js",
                  "planner.js", "registry.js", "shuttle.js", "channels.js", "version.json"];

function majorMinorPatch(v){
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || ""));
  if (!m) throw new Error("версия должна быть X.Y.Z — получено «" + v + "»");
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}
function arg(name, dflt){
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : dflt;
}
function has(name){ return process.argv.indexOf(name) >= 0; }
// журнал сборки: --log ФАЙЛ — как в apps/helper/build.js. Сценарий release
// передаёт --log и выкладывает файл артефактом: причину сбоя на сборщике видно
// без входа в GitHub. Пишется и при успехе, и при провале (в том числе если
// сборка упала на шаге до подписи) — обёртки console и ловушка необработанной
// ошибки собирают всё, что видит человек в журнале шага
const LOG = [];
const LOG_FILE = arg("--log", "");
{
  const origLog = console.log.bind(console), origErr = console.error.bind(console);
  console.log = function(){ const s = Array.prototype.join.call(arguments, " "); LOG.push(s); origLog.apply(null, arguments); };
  console.error = function(){ const s = Array.prototype.join.call(arguments, " "); LOG.push(s); origErr.apply(null, arguments); };
  process.on("exit", () => { writeLog(); });
  process.on("uncaughtException", (e) => {
    LOG.push("✗ " + String((e && e.message) || e).slice(0, 2500));
    writeLog();
    origErr("✗ " + String((e && e.message) || e).slice(0, 2500));
    process.exit(1);
  });
}
function writeLog(){
  if (!LOG_FILE) return;
  try { fs.writeFileSync(LOG_FILE, LOG.join("\n") + "\n"); }
  catch (e){ /* журнал не пишется — сборка и так падает, молчим */ }
}
function run(bin, args, opts){
  const r = spawnSync(bin, args, Object.assign({ encoding: "utf8", timeout: 600000 }, opts || {}));
  const out = String(r.stdout || "") + String(r.stderr || "");
  if (r.status !== 0) throw new Error(bin + " " + args.join(" ") + "\n" + out.trim().slice(-2500));
  return out;
}
function fail(msg){ console.error("✗ " + msg); process.exit(1); }

// ---- где Android SDK -----------------------------------------------------------------
const SDK = arg("--sdk", process.env.ANDROID_SDK_ROOT || "");
if (!SDK || !fs.existsSync(SDK)) fail("задай Android SDK: --sdk ПАПКА или ANDROID_SDK_ROOT (там должны быть platforms/android-34 и build-tools/35.0.0)");
const BT = path.join(SDK, "build-tools", "35.0.0");
const JAR = path.join(SDK, "platforms", "android-34", "android.jar");
for (const p of [BT, JAR]) if (!fs.existsSync(p)) fail("в SDK нет " + p);

const OUT = arg("--out", path.join(ANDROID, "build"));
const WORK = path.join(OUT, ".work");
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(WORK, "assets"), { recursive: true });
fs.mkdirSync(path.join(WORK, "classes"), { recursive: true });

console.log("версия " + VERSION.version + " (versionCode " + VERSION_CODE + ")");

// ---- манифест согласован с version.json ----------------------------------------------
const manifest = fs.readFileSync(path.join(ANDROID, "AndroidManifest.xml"), "utf8");
if (!new RegExp("android:versionName=\"" + VERSION.version + "\"").test(manifest))
  fail("AndroidManifest.xml: versionName должен быть " + VERSION.version);
if (!new RegExp("android:versionCode=\"" + VERSION_CODE + "\"").test(manifest))
  fail("AndroidManifest.xml: versionCode должен быть " + VERSION_CODE);

// ---- 1. assets: страница приложения, библиотеки и номер версии -------------------------
// UI_FILES — страница приложения: те же файлы, что подключает сайт, их раздаёт
// HelperCore с 127.0.0.1 и показывает WebView в MainActivity
for (const f of UI_FILES){
  // version.json — единственный из UI-файлов, что лежит в корне, а не в apps/web
  const src = f === "version.json" ? path.join(ROOT, "version.json") : path.join(ROOT, "apps", "web", f);
  fs.copyFileSync(src, path.join(WORK, "assets", f));
}
fs.copyFileSync(path.join(ROOT, "version.json"), path.join(WORK, "assets", "version.json"));
for (const lib of LIBS){
  if (UI_FILES.includes(lib)) continue;   // уже скопирован как файл страницы
  fs.copyFileSync(path.join(ROOT, "apps", "web", lib), path.join(WORK, "assets", lib));
}
UI_FILES.forEach((f) => console.log("  assets/" + f + " — " + fs.statSync(path.join(WORK, "assets", f)).size + " байт"));

// ---- 2. ресурсы и R.java -----------------------------------------------------------------
// aapt2 собирает ресурсы и манифест в базовый APK и выдаёт R.java — класс с
// номерами ресурсов (иконка в уведомлении ссылается на него)
const resZip = path.join(WORK, "res.zip");
const resDir = path.join(ANDROID, "res");
if (!fs.existsSync(resDir)) fail("нет папки ресурсов " + resDir);
run(path.join(BT, "aapt2"), ["compile", "--dir", resDir, "-o", resZip]);
const genDir = path.join(WORK, "gen");
fs.mkdirSync(genDir, { recursive: true });
const baseApk = path.join(WORK, "base.apk");
run(path.join(BT, "aapt2"), ["link", "-o", baseApk, "-I", JAR,
  "--manifest", path.join(ANDROID, "AndroidManifest.xml"), "-A", path.join(WORK, "assets"),
  "--java", genDir, "--min-sdk-version", "24", "--target-sdk-version", "34",
  "--version-code", String(VERSION_CODE), "--version-name", VERSION.version, resZip]);
console.log("  базовый пакет собран, R.java сгенерирован");

// ---- 3. компиляция Java -----------------------------------------------------------------
const sources = fs.readdirSync(SRC).filter((f) => f.endsWith(".java")).sort()
  .map((f) => path.join(SRC, f));
if (sources.length !== 11) fail("в src должно быть 11 файлов Java — найдено " + sources.length + ": " + sources.map(path.basename).join(", "));
const rJava = [];
(function collect(dir){
  for (const e of fs.readdirSync(dir, { withFileTypes: true })){
    if (e.isDirectory()) collect(path.join(dir, e.name));
    else if (e.name.endsWith(".java")) rJava.push(path.join(dir, e.name));
  }
})(genDir);
if (!rJava.length) fail("aapt2 не выдал R.java");
const where = spawnSync("which", ["javac"], { encoding: "utf8" });
let compileLine;
if (!where.status && String(where.stdout || "").trim()){
  run(String(where.stdout).trim(), ["-encoding", "UTF-8", "-source", "8", "-target", "8", "-nowarn",
    "-bootclasspath", JAR, "-d", path.join(WORK, "classes")].concat(sources).concat(rJava));
  compileLine = "javac (JDK)";
} else {
  const ecj = process.env.FS_ECJ_JAR || "";
  if (!ecj || !fs.existsSync(ecj)) fail("нет javac (JRE) — задай FS_ECJ_JAR (компилятор ecj)");
  run("java", ["-jar", ecj, "-1.8", "-encoding", "UTF-8", "-bootclasspath", JAR, "-d", path.join(WORK, "classes")]
    .concat(sources).concat(rJava));
  compileLine = "ecj (JRE + " + path.basename(ecj) + ")";
}
console.log("  классы скомпилированы: " + compileLine + " — " + sources.length + " файлов приложения + " + rJava.length + " сгенерированных");

// ---- 4. classes.dex ---------------------------------------------------------------------
const classesDir = path.join(WORK, "classes");
const find = spawnSync("find", [classesDir, "-name", "*.class"], { encoding: "utf8" });
const classFiles = String(find.stdout || "").trim().split("\n").filter(Boolean);
run(path.join(BT, "d8"), ["--release", "--lib", JAR, "--output", WORK].concat(classFiles));
console.log("  classes.dex — " + classFiles.length + " классов");

// ---- 5. пакет APK: base + classes.dex, выравнивание ----------------------------------------
const unsigned = path.join(WORK, "unsigned.apk");
fs.copyFileSync(baseApk, unsigned);
// без cwd: пути выше — от корня процесса (репозитория); при относительном
// --out запуск с cwd=WORK ломал бы их (сборка сценария release)
run("zip", ["-q", "-X", "-j", unsigned, path.join(WORK, "classes.dex")]);
const aligned = path.join(WORK, "aligned.apk");
run(path.join(BT, "zipalign"), ["-f", "4", unsigned, aligned]);
console.log("  пакет собран, выровнен");

// ---- 5. подпись ---------------------------------------------------------------------------
let ksPath = arg("--keystore", "");
let ksPass = arg("--ks-pass", "");
if (!ksPath){
  ksPath = path.join(WORK, "build.keystore");
  ksPass = "you-market-build";
  run("keytool", ["-genkeypair", "-keystore", ksPath, "-alias", "youmarket", "-keyalg", "RSA", "-keysize", "2048",
    "-validity", "10950", "-storepass", ksPass, "-keypass", ksPass,
    "-dname", "CN=you.market helper build key, O=judgedikirsanov-dotcom, C=RU"]);
  console.log("  ⚠ ключ подписи создан на одну сборку — обновление поверх не встанет; свой ключ: --keystore (см. README)");
}
const apk = path.join(OUT, "fs-helper-android.apk");
run(path.join(BT, "apksigner"), ["sign", "--ks", ksPath, "--ks-pass", "pass:" + ksPass,
  "--ks-key-alias", "youmarket", "--key-pass", "pass:" + ksPass,
  "--min-sdk-version", "24", "--out", apk, aligned]);
run(path.join(BT, "apksigner"), ["verify", "--print-certs", apk]);
const badging = run(path.join(BT, "aapt2"), ["dump", "badging", apk]);
const pkgLine = (badging.split("\n").filter((l) => l.indexOf("package:") === 0)[0] || "").trim();
console.log("  подписан: " + pkgLine);

// ---- проверки и итог ----------------------------------------------------------------------
const size = fs.statSync(apk).size;
if (size < 50000) fail("APK подозрительно мал: " + size + " байт");
// паспорт установочного файла: его читает tools/make_release_dist.js и проверяет
// сумму и размер без Android SDK; пользователю он не нужен — в выпуск не входит
const info = {
  name: "you-market-helper-android", version: VERSION.version, platform: "android",
  versionCode: VERSION_CODE, sha256: crypto.createHash("sha256").update(fs.readFileSync(apk)).digest("hex"),
  size: size, built: new Date().toISOString()
};
fs.writeFileSync(path.join(OUT, "build-info-android.json"), JSON.stringify(info, null, 2) + "\n");
const listed = run("unzip", ["-l", apk]);
for (const must of ["classes.dex", "assets/index.html", "assets/app.js", "assets/planner.js", "assets/registry.js",
  "assets/channels.js", "assets/shuttle.js", "assets/filter-core.js", "assets/core.js",
  "assets/bridge-lib.js", "assets/version.json", "AndroidManifest.xml", "resources.arsc"])
  if (listed.indexOf(must) < 0) fail("в APK нет " + must);
const dex = spawnSync("unzip", ["-p", apk, "classes.dex"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout || "";
if (dex.indexOf("TestMain") >= 0 || dex.indexOf("ServerMain") >= 0) fail("в APK попали тестовые классы");
console.log("  состав проверен: библиотеки страницы, манифест, классы — на месте; тесты не попали");

if (has("--smoke")){
  const t = spawnSync(process.execPath, [path.join(ANDROID, "tests", "android_tests.js"), "--sdk", SDK,
    "--keystore", ksPath, "--ks-pass", ksPass],
    { encoding: "utf8", timeout: 400000, cwd: ROOT });
  process.stdout.write(String(t.stdout || ""));
  if (t.status !== 0) fail("дымовой тест не прошёл");
}
console.log("APK ГОТОВ: " + path.relative(ROOT, apk) + " — " + (size / 1024 / 1024).toFixed(1) + " МБ, SHA-256 " +
  crypto.createHash("sha256").update(fs.readFileSync(apk)).digest("hex").slice(0, 16) + "…");
