// ============================================================================
// install_test.js — настоящая установка своего Chrome (релизная проверка).
// Скачивает официальный дистрибутив dl.google.com (Windows — MSI через
// msiexec /a, Linux — deb через tar), распаковывает в папку данных,
// поднимает приёмочным запуском (настоящий браузер, порт отладки) и удаляет.
// Запускается в release-сценарии на каждой системе: MSI-путь проверяется
// там, где msiexec есть по-настоящему. ~130 МБ и пара минут.
//
//   node apps/helper/tests/install_test.js
// ============================================================================
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const H = require("../helper.js");

(async function(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-realinstall-"));
  const logs = [];
  const say = (m, c) => { logs.push((c ? "[" + c + "] " : "") + m); console.log("  " + (c ? "[" + c + "] " : "") + m); };
  const env = H.createBrowserEnv({ dataDir: dir, log: say });
  if (!env.status().platform){
    console.log("ПРОПУЩЕНО: для этой системы своего Chrome нет (" + process.platform + "-" + process.arch + ")");
    process.exit(0);
  }
  const t0 = Date.now();
  try {
    const r = await env.install(
      (got, total) => {
        if (!total) return;
        if (got === total || got % (8 * 1048576) < 65536)
          process.stdout.write("  качаю: " + Math.round(got / 1048576) + " из " + Math.round(total / 1048576) + " МБ   \r");
      },
      (p) => console.log("  фаза: " + p));
    console.log("");
    const st = env.status();
    if (!st.current || !fs.existsSync(r.exe)){
      console.log("✗ Chrome не установился: " + JSON.stringify(st));
      process.exit(1);
    }
    console.log("  ✓ настоящий Chrome " + r.version + " стоит в папке помощника (за " +
                Math.round((Date.now() - t0) / 1000) + " с), приёмочный запуск прошёл");
    const junk = fs.readdirSync(env.dir).filter((n) => n.startsWith("."));
    if (junk.length){
      console.log("✗ служебные файлы остались: " + junk.join(", "));
      process.exit(1);
    }
    console.log("  ✓ после установки служебных файлов нет");
    env.remove();
    if (fs.existsSync(env.dir)){
      console.log("✗ после удаления папка браузера осталась");
      process.exit(1);
    }
    console.log("УСТАНОВКА НАСТОЯЩЕГО CHROME ПРОШЛА (" + process.platform + "-" + process.arch + ")");
  } catch (e){
    console.log("");
    console.log("✗ установка не удалась: " + (e && e.message));
    console.log(logs.join("\n"));
    process.exit(1);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){}
  }
})();
