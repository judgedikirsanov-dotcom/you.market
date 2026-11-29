// content-site.js — на странице сайта-агрегатора: мост «страница ↔ расширение».
// 1) объявляет странице, что расширение есть (app.js включает режим расширения);
// 2) пересылает запросы открытия вкладок (fsExtOpen) в фон и возвращает ответ
//    тем же постмесседжем — вместе с id источника: при отказе страница откроет
//    обычное окно сама;
// 3) принимает от фона отчёты выдач (fsExtPayload) и вливает их на страницу
//    обычным postMessage — acceptBridgePayload уже слушает.
(function(){
"use strict";
var api = (typeof browser !== "undefined") ? browser : (typeof chrome !== "undefined" ? chrome : null);
if (!api || !api.runtime) return;

// страница узнаёт, что расширение есть (app.js включает режим расширения)
try { window.postMessage({ fsExtReady: 1 }, window.location.origin); } catch(e){}

api.runtime.sendMessage({ fsExtPing: 1 }).then(function(){
  try { window.postMessage({ fsExtReady: 1 }, window.location.origin); } catch(e){}
}).catch(function(){ /* расширение не отвечает — страница живёт без него */ });

window.addEventListener("message", function(ev){
  if (ev.origin !== window.location.origin) return;
  var m = ev.data;
  if (!m || typeof m !== "object") return;
  if (m.fsExtOpen){
    var req = m.fsExtOpen;
    api.runtime.sendMessage({ fsExtOpen: req })
      .then(function(resp){
        try { window.postMessage({ fsExtOpened: resp || { ok: false, error: "фон не ответил", id: req.id } }, window.location.origin); } catch(e){}
      })
      .catch(function(err){
        try { window.postMessage({ fsExtOpened: { ok: false, error: String(err && err.message || err), id: req.id } },
          window.location.origin); } catch(e){}
      });
  }
});

api.runtime.onMessage.addListener(function(msg){
  if (msg && msg.fsExtPayload){
    try { window.postMessage(msg.fsExtPayload, window.location.origin); } catch(e){}
  }
});
})();
