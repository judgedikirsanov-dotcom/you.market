package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * CrawlLoop — логика обхода страницы без WebView: конверты JS (сбор выдачи,
 * прокрутка, ссылки товаров, страница товара, форма поиска) и циклы опроса.
 * WebView даёт только «окно» (Page): навигация и выполнение JS. Поэтому логика
 * проверяется на JVM с подделкой окна, а на устройстве работает та же.
 *
 * Порядок обхода — как в настольном помощнике (visitSource / readProduct):
 * опрос начинается сразу, результаты могут появиться раньше события load;
 * пока их мало — спрашиваем страницу, достаточно — даём договориться и берём
 * лучший отчёт; витрины и скудная выдача листаются прокруткой; пустая выдача
 * без причины (ни капчи, ни «ничего не найдено») загружается повторно — как
 * человек обновляет зависшую страницу; капча — страница показывается человеку
 * (Human), и обход ждёт выдачу.
 *
 * Как узнать, что в окне уже новая страница: loadUrl в WebView асинхронный, и
 * прежний документ отвечает на опрос ещё некоторое время после навигации —
 * чужие товары, чужая цена. Перед навигацией в прежний документ ставится
 * метка (число); новый документ её не имеет. Срезы с меткой не берём.
 */
final class CrawlLoop {

    // те же тайминги, что в настольном помощнике (apps/helper/helper.js)
    static final long NAV_MS = 15000;         // предельное время на один источник
    static final int POLL_MS = 350;           // как часто спрашиваем страницу
    static final int GOOD_ITEMS = 3;          // «достаточно» результатов у источника
    static final long SETTLE_MS = 600;        // результатов достаточно — даём договориться странице
    static final long STILL_MS = 1200;        // …но не дольше, чем страница стоит на месте без результатов
    static final long AFTER_LOAD_MS = 5000;   // после загрузки ждём появления результатов
    static final int SCROLLS = 3;             // шагов прокрутки у витрин и скудной выдачи
    static final long SCROLL_STEP_MS = 900;   // пауза между шагами — страница подгружает карточки
    static final long RETRY_MS = 1500;        // пауза перед повтором пустой выдачи
    static final long PROBE_MS = 12000;       // страница товара: предельное время
    static final long PROBE_SETTLE_MS = 500;  // цена есть — даём договориться вариантам
    static final long PROBE_AFTER_LOAD_MS = 3000;   // загрузилась, цены нет — хватит
    static final long HUMAN_MS = 120000;      // капча на странице выдачи: сколько ждать человека
    static final long HUMAN_PRODUCT_MS = 45000;      // …на странице товара (один раз за поиск)
    static final int HUMAN_POLL_MS = 1000;
    static final String STAMP = "__fsNavStamp";

    // рабочие значения (тесты их укорачивают)
    long navMs = NAV_MS;
    long probeMs = PROBE_MS;
    long settleMs = SETTLE_MS;
    long stillMs = STILL_MS;
    long afterLoadMs = AFTER_LOAD_MS;
    long scrollStepMs = SCROLL_STEP_MS;
    long retryMs = RETRY_MS;
    long probeSettleMs = PROBE_SETTLE_MS;
    long probeAfterLoadMs = PROBE_AFTER_LOAD_MS;
    long humanMs = HUMAN_MS;
    long humanProductMs = HUMAN_PRODUCT_MS;
    int scrolls = SCROLLS;
    int pollMs = POLL_MS;
    int humanPollMs = HUMAN_POLL_MS;

    /** окно страницы: навигация и выполнение JS */
    interface Page {
        /** открыть адрес; возвращает метку, поставленную в прежний документ (0 — не удалось) */
        long open(String url);

        /** выполнить JS; ответ WebView — JSON-значение — или null, если страница не ответила */
        String eval(String js);

        /** страница после open загрузилась (событие загрузки) */
        boolean loaded();

        long loadedAt();

        /** ошибка сети при навигации (пусто, если её не было) */
        String navError();
    }

    /** антибот: показать окно человеку и спрятать обратно; null — показать некому */
    interface Human {
        void show(String why);

        void hide();
    }

    private final String libsJs;      // «(function(){ …библиотеки страницы… ;})()»
    private final Human human;
    private volatile boolean humanSkipped;   // окно проверки закрыли — ждать человека не нужно

    CrawlLoop(String libsJs, Human human) {
        this.libsJs = libsJs == null ? "" : libsJs;
        this.human = human;
    }

    /** страницу с капчей есть кому показать */
    boolean hasHuman() {
        return human != null;
    }

    /** пользователь закрыл окно проверки («продолжить поиск»): обход перестаёт
     *  ждать человека и идёт дальше по источникам */
    void skipHuman() {
        humanSkipped = true;
    }

    /** библиотеки страницы одним выражением: ставит window.FilterCore, FSCore, FSBridge */
    static String libsJs(String filterCore, String core, String bridgeLib) {
        return "(function(){" + filterCore + "\n;\n" + core + "\n;\n" + bridgeLib + "\n;})()";
    }

    // ---- конверты JS ------------------------------------------------------------------

    /** ставит библиотеки страницы, если страница их ещё не знает */
    private String ensureLibs() {
        return "if (typeof window.FSBridge === 'undefined') { " + libsJs + " } ";
    }

    /** метка прежнего документа в ответе конверта: -1 — документ новый */
    private static String stampExpr() {
        return "(typeof window." + STAMP + " === 'number' ? window." + STAMP + " : -1)";
    }

    /** конверт «библиотеки + сбор»: ok, url, st (метка), wd (navigator.webdriver),
     *  n (товаров), ai (есть ИИ-ответ), hl (длина html, когда товаров нет),
     *  p — отчёт строкой JSON; без товаров — b (антибот), e («ничего не нашёл»),
     *  d (диагноз страницы: заголовок, число ссылок и заголовков). Один конверт — один опрос. */
    String collectEnvelope() {
        return "(function(){ try { " + ensureLibs() +
                "var p = window.FSBridge.buildPayload(window.FSBridge.collect());" +
                "var n = (p.items || []).length, h = String(p.html || '')," +
                "r = { ok: 1, url: location.href, st: " + stampExpr() + ", wd: navigator.webdriver, n: n," +
                " ai: !!(p.ai && p.ai.text), hl: h.length, p: JSON.stringify(p) };" +
                "if (!n){ try {" +
                "r.b = (window.FSCore && window.FSCore.detectBlock) ? (window.FSCore.detectBlock(h) || '') : '';" +
                "r.e = (window.FSCore && window.FSCore.detectEmpty) ? (window.FSCore.detectEmpty(h) || '') : '';" +
                "r.d = window.FSBridge.pageDiag(document); } catch (x) {} }" +
                "return JSON.stringify(r);" +
                "} catch (e) { return JSON.stringify({ ok: 0, st: " + stampExpr() + ", error: String(e && e.message || e) }); } })()";
    }

    /** прокрутка витрины: в самый низ — страница подгрузит следующие карточки */
    static String scrollJs() {
        return "(function(){ try { var h = Math.max(document.body ? document.body.scrollHeight : 0, " +
                "document.documentElement ? document.documentElement.scrollHeight : 0); window.scrollTo(0, h); return '1'; } " +
                "catch (e) { return '0'; } })()";
    }

    /** какие ссылки выдачи открыть за ценами — «как человек» (pickProductTargets) */
    String targetsEnvelope(String itemsJson, int limit, String q) {
        return "(function(){ try { " + ensureLibs() +
                "var t = window.FSBridge.pickProductTargets(" + itemsJson + ", document, " + limit + ", " + jsStr(q) + ");" +
                "return JSON.stringify({ ok: 1, t: t || [] });" +
                "} catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
    }

    /** страница товара: цена с самой страницы (productCollect) */
    String productEnvelope() {
        return "(function(){ try { " + ensureLibs() +
                "return JSON.stringify({ ok: 1, url: location.href, st: " + stampExpr() + ", p: window.FSBridge.productCollect() });" +
                "} catch (e) { return JSON.stringify({ ok: 0, error: String(e && e.message || e) }); } })()";
    }

    /** страница без цены: почему (антибот — core.js detectBlock) и есть ли форма поиска магазина */
    String pageMarkEnvelope() {
        return "(function(){ try { var d = document; " + ensureLibs() +
                "return JSON.stringify({ ok: 1, " +
                "why: (window.FSCore && window.FSCore.detectBlock) ? (window.FSCore.detectBlock(d.documentElement.outerHTML) || '') : '', " +
                "f: window.FSBridge.detectSearchForm(d) });" +
                "} catch (e) { return JSON.stringify({ ok: 0 }); } })()";
    }

    /** строка Java — строковый литерал JS (разделители строк U+2028/U+2029 экранируем) */
    private static String jsStr(String s) {
        String j = Json.write(s == null ? "" : s);
        return j.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    // ---- разбор ответа окна -------------------------------------------------------------

    /** выполнить конверт и разобрать его ответ; null — страница не ответила */
    private Map<String, Object> evalJson(Page page, String js) {
        String cb = page.eval(js);
        if (cb == null) return null;
        try {
            Object outer = Json.parse(cb);
            if (!(outer instanceof String)) return null;
            Object env = Json.parse((String) outer);
            return env instanceof Map ? asMap(env) : null;
        } catch (Json.JsonError ignored) {
            return null;
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asMap(Object o) {
        return (Map<String, Object>) o;
    }

    private static double num(Object v, double dflt) {
        return v instanceof Number ? ((Number) v).doubleValue() : dflt;
    }

    private static boolean ok(Object v) {
        return v instanceof Boolean ? (Boolean) v : num(v, 0) != 0;
    }

    private static String str(Object v) {
        return v == null ? "" : String.valueOf(v);
    }

    /** ответ относится к документу, открытому нашей навигацией (не прежнему) */
    private static boolean fresh(Map<String, Object> env, long stamp) {
        return stamp == 0 || num(env.get("st"), -2) != stamp;
    }

    // ---- один источник: навигация → опрос → лучший отчёт ------------------------------

    /** выдача: state ok (items, empty, note), blocked (антибот) или err */
    HelperCore.Result visit(Page page, HelperCore.Source src, HelperCore.Job job) {
        HelperCore.Result r = visitOnce(page, src, job);
        // выдача пуста, а причины на странице нет: одна повторная загрузка — так
        // человек обновляет зависшую страницу; после повтора отчёт честный
        if ("ok".equals(r.state) && r.items == 0 && r.empty.isEmpty() && r.loaded && !job.cancelled) {
            sleep(retryMs);
            if (!job.cancelled) r = visitOnce(page, src, job);
        }
        return r;
    }

    /** клик «принять все» на баннере согласия (те же строки, что CONSENT_CLICK
     *  в настольном помощнике): точное совпадение текста — точный клик */
    static final String CONSENT_CLICK =
        "(function(){try{var all=Array.prototype.slice.call(document.querySelectorAll('button,input[type=submit],a[role=button]'));"
      + "var byExact=all.filter(function(x){return /^(принять все|принять всё|согласиться на все|accept all)$/i.test(String(x.textContent||'').trim()+' '+String(x.value||'').trim());})[0];"
      + "var byPart=all.filter(function(x){return /принять все|принять всё|accept all/i.test(String(x.textContent||'')+String(x.value||''));})[0];"
      + "var b=byExact||byPart;if(b){b.click();return '1';}return '0';}catch(e){return '0';}})()";

    private HelperCore.Result visitOnce(Page page, HelperCore.Source src, HelperCore.Job job) {
        long t0 = System.currentTimeMillis();
        long stamp = page.open(src.url);
        String best = null, bestUrl = "", lastErr = "", why = "", empty = "";
        Map<String, Object> diag = null;
        int bestScore = 0, scrolls = 0;
        long bestHl = -1, goodSince = 0, stillSince = 0, prevLen = -1, scrollAt = 0;
        Boolean wd = null;
        long consentTried = 0;
        // листаем витрину или выдачу, где мало результатов: остальные строки
        // выдачи ведёт отдельная страница (src.page2), её не скроллируем
        boolean scrolling = src.feed || bestScore < GOOD_ITEMS;
        while (System.currentTimeMillis() - t0 < navMs && !job.cancelled) {
            Map<String, Object> env = evalJson(page, collectEnvelope());
            if (env != null) {
                if (ok(env.get("ok")) && fresh(env, stamp)) {
                    int n = (int) num(env.get("n"), 0);
                    boolean ai = Boolean.TRUE.equals(env.get("ai"));
                    String payload = str(env.get("p"));
                    int score = n + (ai ? 2 : 0);
                    long hlen = (long) num(env.get("hl"), -1);
                    long len = n > 0 ? -1 : hlen;
                    // страница может дозревать: парсер стоял на скрипте в голове
                    // (медленная сеть, капча), первый опрос взял огрызок — при том
                    // же счёте берём более полный документ, а не первый срез
                    if (best == null || score > bestScore || (score == bestScore && hlen > bestHl)) {
                        best = payload;
                        bestUrl = str(env.get("url"));
                        bestScore = score;
                        bestHl = hlen;
                        why = str(env.get("b"));
                        empty = str(env.get("e"));
                        diag = env.get("d") instanceof Map ? asMap(env.get("d")) : null;
                    }
                    scrolling = src.feed || bestScore < GOOD_ITEMS;
                    // согласие cookies: баннер стоит над выдачей — пробуем принять
                    // сами (один раз за визит), как человек
                    if (consentTried == 0 && page.loaded() && bestScore == 0 && why.contains("согласие")) {
                        consentTried = System.currentTimeMillis();
                        if ("1".equals(page.eval(CONSENT_CLICK))) {
                            // тихо: выдача должна прийти в следующих опросах
                            goodSince = 0;
                        }
                    }
                    goodSince = bestScore >= GOOD_ITEMS ? (goodSince != 0 ? goodSince : System.currentTimeMillis()) : 0;
                    long now = System.currentTimeMillis();
                    if (page.loaded() && scrolls < this.scrolls && scrolling
                            && now - (scrollAt != 0 ? scrollAt : page.loadedAt()) >= scrollStepMs) {
                        scrolls++;
                        scrollAt = now;
                        page.eval(scrollJs());
                    }
                    // после загрузки страница без результатов, которая не меняется (капча,
                    // согласие, пустая выдача), — ждать нечего; но выдачу, которую
                    // страница дорисовывает чуть позже (изменилась длина html — счётчик заново),
                    // ещё успеваем подобрать
                    if (page.loaded() && bestScore == 0 && len == prevLen) stillSince = stillSince != 0 ? stillSince : now;
                    else stillSince = 0;
                    prevLen = len;
                    Object w = env.get("wd");
                    wd = w instanceof Boolean ? (Boolean) w : null;
                    lastErr = "";
                    boolean more = page.loaded() && scrolls < this.scrolls && scrolling;   // листание не закончено
                    if (stillSince != 0 && now - stillSince >= stillMs && !more) break;
                    if (goodSince != 0 && now - goodSince >= settleMs && !more) break;
                } else {
                    lastErr = str(env.get("error"));
                }
            }
            if (page.loaded() && System.currentTimeMillis() - page.loadedAt() > afterLoadMs) break;
            // сеть не ответила (адрес не разрешается, соединение оборвалось) — ждать нечего
            if (best == null && !page.navError().isEmpty()) break;
            sleep(pollMs);
        }
        long ms = System.currentTimeMillis() - t0;
        String limit = "страница не загрузилась за " + Math.round(navMs / 1000.0) + " с";
        if (job.cancelled) return HelperCore.Result.err("отменено", ms);
        if (best == null) return HelperCore.Result.err(!page.navError().isEmpty() ? "сеть: " + page.navError()
                : (lastErr.isEmpty() ? limit : lastErr), ms);
        if (!page.loaded() && bestScore == 0) return HelperCore.Result.err(limit, ms);
        if (bestScore == 0 && !why.isEmpty()) return HelperCore.Result.blocked(beforeDash(why), best, bestUrl, ms, page.loaded(), wd);
        HelperCore.Result r = HelperCore.Result.ok(best, bestUrl, bestScore, ms, page.loaded(), wd);
        if (bestScore == 0) {
            r.empty = empty;
            r.note = empty.isEmpty() && diag != null
                    ? "страница «" + (str(diag.get("t")).isEmpty() ? "без заголовка" : str(diag.get("t"))) + "»: ссылок "
                      + (int) num(diag.get("a"), 0) + ", заголовков " + (int) num(diag.get("h3"), 0)
                      + (num(diag.get("st"), 0) != 0 ? ", статус " + (int) num(diag.get("st"), 0) : "")
                    : "";
        }
        return r;
    }

    /** «капча (антибот) — выдача с этой сети недоступна» → «капча (антибот)» */
    private static String beforeDash(String why) {
        int at = why.indexOf(" — ");
        return at > 0 ? why.substring(0, at) : why;
    }

    // ---- антибот: страница показывается человеку ----------------------------------------

    /** капча на странице выдачи: ждём, пока человек пройдёт проверку и страница
     *  перезагрузится в выдачу; ok («после вашей проверки») или err */
    HelperCore.Result unblock(Page page, HelperCore.Source src, HelperCore.Result blocked, HelperCore.Job job) {
        if (human == null || job.cancelled)
            return HelperCore.Result.err(blocked.error + " — выдайте выдачу руками (кнопкой в чипах) или пройдите проверку в браузере", blocked.ms);
        long t0 = System.currentTimeMillis();
        String best = null, bestUrl = "";
        int bestScore = 0;
        Boolean wd = null;
        humanSkipped = false;
        human.show(blocked.error);
        try {
            while (System.currentTimeMillis() - t0 < humanMs && !job.cancelled && !humanSkipped) {
                Map<String, Object> env = evalJson(page, collectEnvelope());
                if (env != null && ok(env.get("ok"))) {
                    int score = (int) num(env.get("n"), 0) + (Boolean.TRUE.equals(env.get("ai")) ? 2 : 0);
                    if (score > 0 && (best == null || score > bestScore)) {
                        best = str(env.get("p"));
                        bestUrl = str(env.get("url"));
                        bestScore = score;
                    }
                    Object w = env.get("wd");
                    if (w instanceof Boolean) wd = (Boolean) w;
                }
                if (best != null) break;
                sleep(humanPollMs);
            }
        } finally {
            human.hide();
        }
        long ms = blocked.ms + (System.currentTimeMillis() - t0);
        if (best != null) {
            HelperCore.Result r = HelperCore.Result.ok(best, bestUrl, bestScore, ms, true, wd);
            r.note = "после вашей проверки";
            return r;
        }
        // окно проверки закрыли («продолжить поиск») — не ждём до конца минуты
        if (humanSkipped || job.cancelled)
            return HelperCore.Result.err(blocked.error + " — проверка пропущена", System.currentTimeMillis() - t0);
        return HelperCore.Result.err(blocked.error + " — проверка не пройдена за " + Math.round(humanMs / 1000.0) + " с",
                System.currentTimeMillis() - t0);
    }

    /** капча на странице товара: ждём цену (заполняет probe) — true, когда дождались */
    boolean humanize(Page page, String url, HelperCore.Probe probe, HelperCore.Job job) {
        if (human == null || job.cancelled) return false;
        long t0 = System.currentTimeMillis();
        HelperCore.Probe got = null;
        humanSkipped = false;
        human.show(probe.why);
        try {
            while (System.currentTimeMillis() - t0 < humanProductMs && !job.cancelled && !humanSkipped && got == null) {
                Map<String, Object> env = evalJson(page, productEnvelope());
                if (env != null && ok(env.get("ok"))) {
                    Map<String, Object> p = env.get("p") instanceof Map ? asMap(env.get("p")) : null;
                    if (p != null && priceOf(p) > 0) {
                        got = new HelperCore.Probe();
                        fill(got, str(env.get("url")), p);
                    }
                }
                if (got == null) sleep(humanPollMs);
            }
        } finally {
            human.hide();
        }
        if (got == null) return false;
        got.ms = probe.ms + (System.currentTimeMillis() - t0);
        probe.url = got.url;
        probe.title = got.title;
        probe.price = got.price;
        probe.currency = got.currency;
        probe.img = got.img;
        probe.via = got.via;
        probe.ms = got.ms;
        return true;
    }

    // ---- проверка цен (3.12) -----------------------------------------------------------

    /** какие ссылки выдачи открыть за ценами: {url, title}, до limit штук */
    List<String[]> targets(Page page, String payloadRaw, int limit, String q) {
        List<String[]> out = new ArrayList<String[]>();
        String itemsJson = "[]";
        try {
            Object items = Json.parseObject(payloadRaw).get("items");
            if (items instanceof List) itemsJson = Json.write(items);
        } catch (Json.JsonError ignored) {
            return out;
        }
        Map<String, Object> env = evalJson(page, targetsEnvelope(itemsJson, limit, q == null ? "" : q));
        if (env == null || !ok(env.get("ok")) || !(env.get("t") instanceof List)) return out;
        for (Object o : (List<?>) env.get("t")) {
            if (!(o instanceof Map)) continue;
            String url = str(asMap(o).get("url"));
            if (!url.isEmpty()) out.add(new String[]{url, str(asMap(o).get("title"))});
        }
        return out;
    }

    /** страница товара (цена) или главная магазина (форма поиска) */
    HelperCore.Probe probe(Page page, String url, HelperCore.Job job) {
        long t0 = System.currentTimeMillis();
        HelperCore.Probe out = new HelperCore.Probe();
        out.url = url == null ? "" : url;
        long stamp = page.open(out.url);
        Map<String, Object> best = null;
        String bestUrl = "";
        long since = 0;
        while (System.currentTimeMillis() - t0 < probeMs && !job.cancelled) {
            Map<String, Object> env = evalJson(page, productEnvelope());
            if (env != null && ok(env.get("ok")) && fresh(env, stamp)) {
                Map<String, Object> p = env.get("p") instanceof Map ? asMap(env.get("p")) : null;
                // название появляется раньше цены (страница дорисовывает) — берём срез с ценой
                boolean priced = p != null && priceOf(p) > 0;
                if (p != null && (priced || !str(p.get("title")).isEmpty())
                        && (best == null || (priced && priceOf(best) <= 0))) {
                    best = p;
                    bestUrl = str(env.get("url"));
                }
                if (priced) since = since != 0 ? since : System.currentTimeMillis();
            }
            long now = System.currentTimeMillis();
            if (since != 0 && now - since >= probeSettleMs) break;                   // цена есть — даём договориться вариантам
            if (page.loaded() && now - page.loadedAt() > probeAfterLoadMs) break;    // загрузилась, цены нет — хватит
            // сеть не ответила — ждать нечего
            if (best == null && !page.navError().isEmpty()) break;
            sleep(pollMs);
        }
        out.ms = System.currentTimeMillis() - t0;
        if (best != null) fill(out, bestUrl.isEmpty() ? out.url : bestUrl, best);
        if (job.cancelled) {
            out.error = "отменено";
            return out;
        }
        if (best == null && !page.navError().isEmpty()) out.error = "сеть: " + page.navError();
        // почему на странице нет цены (антибот) и есть ли форма поиска магазина
        Map<String, Object> mark = evalJson(page, pageMarkEnvelope());
        if (mark != null && ok(mark.get("ok"))) {
            out.why = str(mark.get("why"));
            if (mark.get("f") instanceof Map) {
                Map<String, Object> f = asMap(mark.get("f"));
                out.formUrl = str(f.get("url"));
                out.formHost = str(f.get("host"));
            }
        }
        if (best == null && out.error.isEmpty() && !page.loaded())
            out.error = "страница не загрузилась за " + Math.round(probeMs / 1000.0) + " с";
        return out;
    }

    private static void fill(HelperCore.Probe out, String url, Map<String, Object> product) {
        out.url = url;
        out.title = str(product.get("title"));
        out.price = priceOf(product);
        out.currency = str(product.get("currency"));
        out.img = str(product.get("img"));
        out.via = str(product.get("via"));
    }

    private static double priceOf(Map<String, Object> product) {
        Object v = product.get("price");
        if (v instanceof Number) return ((Number) v).doubleValue();
        if (v instanceof String && !((String) v).isEmpty()) return PriceHistory.parsePrice((String) v);
        return 0;
    }

    private static void sleep(long ms) {
        if (ms <= 0) return;
        try { Thread.sleep(ms); }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }
}
