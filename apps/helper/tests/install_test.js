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

// журнал и в консоль, и в install_test.log — шаг аннотации релиза показывает
// его хвост: причина сбоя установки видна без входа в GitHub
const LOG_FILE = path.join(process.cwd(), "install_test.log");
try { fs.writeFileSync(LOG_FILE, "install_test " + new Date().toISOString() + "\n"); } catch (e){}
const tee = function(s){
  console.log(s);
  try { fs.appendFileSync(LOG_FILE, s + "\n"); } catch (e){}
};

(async function(){
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-helper-realinstall-"));
  const logs = [];
  const say = (m, c) => { const s = "  " + (c ? "[" + c + "] " : "") + m; logs.push(s.trim()); tee(s); };
  const env = H.createBrowserEnv({ dataDir: dir, log: say });
  if (!env.status().platform){
    tee("ПРОПУЩЕНО: для этой системы своего Chrome нет (" + process.platform + "-" + process.arch + ")");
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
      (p) => tee("  фаза: " + p));
    tee("");
    const st = env.status();
    if (!st.current || !fs.existsSync(r.exe)){
      tee("✗ Chrome не установился: " + JSON.stringify(st));
      process.exit(1);
    }
    tee("  ✓ настоящий Chrome " + r.version + " стоит в папке помощника (за " +
        Math.round((Date.now() - t0) / 1000) + " с), приёмочный запуск прошёл");
    const junk = fs.readdirSync(env.dir).filter((n) => n.startsWith("."));
    if (junk.length){
      tee("✗ служебные файлы остались: " + junk.join(", "));
      process.exit(1);
    }
    tee("  ✓ после установки служебных файлов нет");
    env.remove();
    if (fs.existsSync(env.dir)){
      tee("✗ после удаления папка браузера осталась");
      process.exit(1);
    }
    tee("УСТАНОВКА НАСТОЯЩЕГО CHROME ПРОШЛА (" + process.platform + "-" + process.arch + ")");
  } catch (e){
    tee("");
    tee("✗ установка не удалась: " + (e && e.message));
    tee(logs.join("\n"));
    process.exit(1);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e){}
  }
})();
