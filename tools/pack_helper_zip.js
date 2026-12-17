// pack_helper_zip.js — упаковка Rust-бинарника помощника в архив выпуска
// (fs-helper-<платформа>.zip), каким его ждёт tools/make_release_dist.js:
// web/ (страница приложения) + лицензии + build-info.json + бинарник последним.
// Запускается в job helper релиза; платформа — по process.platform.
const fs = require("fs");
const path = require("path");
const dist = require("./make_release_dist.js");

const ROOT = path.join(__dirname, "..");
const exeName = process.platform === "win32" ? "you-market-helper.exe" : "you-market-helper";
const platform = process.platform === "win32" ? "windows-x64" : "linux-x64";
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "version.json"), "utf8")).version;

const files = dist.helperFiles("fs-helper-" + platform + ".zip").map((n) => {
  let data;
  if (n === exeName) data = fs.readFileSync(path.join("helper-dist", exeName));
  else if (n === "build-info.json")
    data = Buffer.from(JSON.stringify({ name: "you-market-helper", version: version, platform: platform, runtime: "rust" }) + "\n");
  else if (n === "web/version.json") data = fs.readFileSync(path.join(ROOT, "version.json"));
  else if (n.startsWith("web/")) data = fs.readFileSync(path.join(ROOT, "apps/web", n.slice(4)));
  else if (n === "LICENSE.txt") data = fs.readFileSync(path.join(ROOT, "LICENSE"));
  else data = Buffer.from("you.market helper " + version + " — сайт проекта и README выпуска\n");
  return { name: n, data: data, mode: n === exeName ? 0o100755 : 0o100644 };
});

const zip = dist.zipStored(files);
fs.writeFileSync(path.join("helper-dist", "fs-helper-" + platform + ".zip"), zip);
console.log("упакован: fs-helper-" + platform + ".zip — " + zip.length + " байт");
