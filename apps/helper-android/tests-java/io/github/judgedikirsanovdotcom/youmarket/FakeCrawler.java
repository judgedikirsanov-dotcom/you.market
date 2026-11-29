package io.github.judgedikirsanovdotcom.youmarket;

/**
 * FakeCrawler — обход-подделка для тестов HelperCore на обычной JVM: отвечает
 * тем, что написали в сценарии, без браузера. Как fake_net.js в тестах настольного
 * помощника. Если результат в сценарии не задан — отвечает успехом с одним товаром.
 */
public final class FakeCrawler implements HelperCore.Crawler {

    public static final class Script {
        public HelperCore.Result result;   // что вернуть (null — успех с одним товаром)
        public long sleepMs = 0;            // сколько «обходить» (для отмены и замены)
    }

    public final Script script;
    public int visits = 0;

    public FakeCrawler(Script script) {
        this.script = script;
    }

    @Override
    public HelperCore.Result visit(HelperCore.Source src, HelperCore.Job job) {
        visits++;
        long until = System.currentTimeMillis() + script.sleepMs;
        while (System.currentTimeMillis() < until && !job.cancelled) {
            try { Thread.sleep(20); }
            catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
        }
        if (script.result != null) return script.result;
        return HelperCore.Result.ok("{\"q\":\"велосипед\",\"items\":[{\"t\":\"товар\"}]}", src.url, 1, 5, true, false);
    }
}
