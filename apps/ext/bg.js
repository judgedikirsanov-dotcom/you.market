// ============================================================================
// bg.js — фоновый скрипт расширения-моста (Chrome MV3 service_worker /
// Firefox MV3 event page; общий код, без веток по браузеру).
//
// Принцип: расширение знает СВОИ вкладки по tabId. Вкладки, открытые сайтом
// через fsExtOpen, попадают в ourTabs; отчёты приходят ТОЛЬКО от них, их же
// расширение закрывает. Вкладка ручного поиска пользователя не в ourTabs —
// content-serp на ней даже не собирает выдачу (сперва спрашивает fsIsOurs),
// а bg молча игнорирует любое её сообщение. Ничего «возвращать на сайт»
// невозможно by design.
//
// Состояние: список «своих» вкладок лежит в storage.session — service worker
// Chrome засыпает через 30 с без событий, и всё, что только в памяти,
// теряется (медленная выдача отвечала бы «чужой»). Вкладки сайта не
// запоминаем вовсе: в момент отчёта они ищутся tabs.query по адресу сайта.
// Адрес открываемой вкладки сверяется со списком serp_allow.js.
// ============================================================================
"use strict";
if (typeof importScripts === "function") importScripts("serp_allow.js");   // Firefox: файл первый в background.scripts

  var api = (typeof browser !== "undefined") ? browser : (typeof chrome !== "undefined" ? chrome : null);
if (api){
  var ourTabs = new Map();        // tabId → id источника: вкладки, открытые расширением
  var session = (api.storage && api.storage.session) ? api.storage.session : null;
  if (!session) console.warn("[fs-bridge] нет chrome.storage.session (нужно разрешение storage в манифесте) — список вкладок живёт только в памяти и спадёт при засыпании фона");

  // список «своих» вкладок восстанавливается раньше первого ответа: каждое
  // сообщение ждёт этого обещания. Хранилища нет — живём по памяти
  var restored = session ? session.get("ourTabs").then(function(r){
    var saved = (r && r.ourTabs) || {};
    Object.keys(saved).forEach(function(k){ ourTabs.set(Number(k), saved[k]); });
  }).catch(function(){}) : Promise.resolve();

  // Map не сериализуется — в хранилище уходит объект «tabId → источник»
  function saveTabs(){
    var saved = {};
    ourTabs.forEach(function(src, tabId){ saved[tabId] = src; });
    return session ? session.set({ ourTabs: saved }).catch(function(){}) : Promise.resolve();
  }

  // сайт просит открыть вкладку выдачи (и запомнить её как «нашу»)
  function openTab(req, from){
    var url = String(req.url || "");
    var refuse = function(why){ return { ok: false, error: why, id: req.id }; };
    if (from && !siteAllowed(from)) return Promise.resolve(refuse("запрос не со страницы сайта"));
    if (!openAllowed(url)) return Promise.resolve(refuse("адрес не из списка источников"));
    return api.tabs.create({ url: url, active: !!req.active }).then(function(tab){
      ourTabs.set(tab.id, String(req.id || ""));
      return saveTabs().then(function(){ return { ok: true, tabId: tab.id, id: req.id }; });
    }, function(err){ return refuse(String(err && err.message || err)); });
  }

  // отчёт с выдачи: переслать на вкладки сайта и закрыть СВОЮ вкладку; чужая — молча
  function deliver(tabId, payload){
    if (!ourTabs.has(tabId)) return Promise.resolve(null);
    return api.tabs.query({ url: SITE_MATCH }).then(function(tabs){
      return Promise.all(tabs.map(function(t){
        return api.tabs.sendMessage(t.id, { fsExtPayload: payload }).catch(function(){});
      }));
    }).then(function(){
      ourTabs.delete(tabId);
      return saveTabs();
    }).then(function(){
      return api.tabs.remove(tabId).catch(function(){});
    });
  }

  function handle(msg, sender){
    var tab = sender && sender.tab;
    if (!msg || !tab) return Promise.resolve(null);
    // адрес отправителя: у расширения есть permission tabs — tab.url виден
    var from = String((sender && sender.url) || tab.url || "");
    if (msg.fsExtOpen) return openTab(msg.fsExtOpen, from);
    if (msg.fsExtPing) return Promise.resolve({ ok: true });
    if (msg.fsIsOurs) return restored.then(function(){ return { ours: ourTabs.has(tab.id) }; });
    if (msg.fsSerpPayload) return restored.then(function(){ return deliver(tab.id, msg.fsSerpPayload); });
    return Promise.resolve(null);
  }

  api.runtime.onMessage.addListener(function(msg, sender, sendResponse){
    handle(msg, sender).then(sendResponse, function(err){
      sendResponse({ ok: false, error: String(err && err.message || err) });
    });
    return true;   // ответ придёт асинхронно
  });

  // закрытую вкладку (пользователем, сайтом) вычёркиваем из списка
  api.tabs.onRemoved.addListener(function(tabId){
    restored.then(function(){ if (ourTabs.delete(tabId)) return saveTabs(); });
  });
}
