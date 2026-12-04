package io.github.judgedikirsanovdotcom.youmarket;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Json — чтение и запись JSON без внешних библиотек (как весь проект: без зависимостей).
 *
 * Чтение: объекты — LinkedHashMap (порядок ключей сохраняется), массивы — ArrayList,
 * строки — String, числа — Double, ещё Boolean и null.
 *
 * Запись: Map, Iterable, Number (целые — как целые), Boolean, String, null и
 * Json.raw(...) — уже готовый JSON, который вставляется как есть: так отчёт
 * страницы (payload) проходит сквозь помощника, не пересобираясь и не искажаясь.
 */
public final class Json {

    private Json() {}

    /** Кусок уже готового JSON для метода write. */
    public static final class Raw {
        public final String json;

        public Raw(String json) { this.json = json; }
    }

    public static class JsonError extends RuntimeException {
        private static final long serialVersionUID = 1L;

        public JsonError(String message) { super(message); }
    }

    // ---- чтение ---------------------------------------------------------------------

    public static Object parse(String s) {
        P p = new P(s);
        p.ws();
        Object v = p.value();
        p.ws();
        if (!p.eof()) throw new JsonError("JSON: лишнее после значения (позиция " + p.i + ")");
        return v;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String s) {
        Object v = parse(s);
        if (!(v instanceof Map)) throw new JsonError("JSON: ожидался объект");
        return (Map<String, Object>) v;
    }

    public static String str(Object v, String fallback) {
        return v == null ? fallback : String.valueOf(v);
    }

    private static final class P {
        final String s;
        int i = 0;

        P(String s) { this.s = s; }

        boolean eof() { return i >= s.length(); }

        char peek() {
            if (eof()) throw new JsonError("JSON: строка кончилась");
            return s.charAt(i);
        }

        char next() {
            char c = peek();
            i++;
            return c;
        }

        void ws() {
            while (!eof() && s.charAt(i) <= ' ') i++;
        }

        void expect(char c) {
            if (next() != c) throw new JsonError("JSON: ожидался «" + c + "» в позиции " + (i - 1));
        }

        void lit(String word) {
            if (!s.startsWith(word, i)) throw new JsonError("JSON: мусор в позиции " + i);
            i += word.length();
        }

        int depth = 0;

        Object value() {
            // вложенность ограничена: глубокий JSON не должен переполнять стек потока
            if (++depth > 200) throw new JsonError("JSON: слишком глубокая вложенность");
            try { return valueAtDepth(); }
            finally { depth--; }
        }

        Object valueAtDepth() {
            char c = peek();
            if (c == '{') return object();
            if (c == '[') return array();
            if (c == '"') return string();
            if (c == 't') { lit("true"); return Boolean.TRUE; }
            if (c == 'f') { lit("false"); return Boolean.FALSE; }
            if (c == 'n') { lit("null"); return null; }
            return number();
        }

        Map<String, Object> object() {
            Map<String, Object> m = new LinkedHashMap<String, Object>();
            expect('{');
            ws();
            if (peek() == '}') { i++; return m; }
            while (true) {
                ws();
                String key = string();
                ws();
                expect(':');
                ws();
                m.put(key, value());
                ws();
                char c = next();
                if (c == '}') return m;
                if (c != ',') throw new JsonError("JSON: ожидался «,» или «}» в позиции " + (i - 1));
            }
        }

        List<Object> array() {
            List<Object> list = new ArrayList<Object>();
            expect('[');
            ws();
            if (peek() == ']') { i++; return list; }
            while (true) {
                ws();
                list.add(value());
                ws();
                char c = next();
                if (c == ']') return list;
                if (c != ',') throw new JsonError("JSON: ожидался «,» или «]» в позиции " + (i - 1));
            }
        }

        String string() {
            expect('"');
            StringBuilder b = new StringBuilder();
            while (true) {
                char c = next();
                if (c == '"') return b.toString();
                if (c != '\\') { b.append(c); continue; }
                char e = next();
                switch (e) {
                    case '"': b.append('"'); break;
                    case '\\': b.append('\\'); break;
                    case '/': b.append('/'); break;
                    case 'b': b.append('\b'); break;
                    case 'f': b.append('\f'); break;
                    case 'n': b.append('\n'); break;
                    case 'r': b.append('\r'); break;
                    case 't': b.append('\t'); break;
                    case 'u':
                        if (i + 4 > s.length()) throw new JsonError("JSON: обрезанная \\u-последовательность");
                        try { b.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); }
                        catch (NumberFormatException x) { throw new JsonError("JSON: не шестнадцатеричное \\uXXXX"); }
                        i += 4;
                        break;
                    default:
                        throw new JsonError("JSON: неизвестная последовательность \\" + e);
                }
            }
        }

        Double number() {
            int start = i;
            while (!eof() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            if (start == i) throw new JsonError("JSON: ждал значение, увидел «" + peek() + "» в позиции " + i);
            try { return Double.valueOf(Double.parseDouble(s.substring(start, i))); }
            catch (NumberFormatException x) { throw new JsonError("JSON: не число: " + s.substring(start, i)); }
        }
    }

    // ---- запись ---------------------------------------------------------------------

    public static String write(Object v) {
        StringBuilder b = new StringBuilder();
        w(b, v);
        return b.toString();
    }

    private static void w(StringBuilder b, Object v) {
        if (v == null) { b.append("null"); return; }
        if (v instanceof Raw) { b.append(((Raw) v).json); return; }
        if (v instanceof String) { quote(b, (String) v); return; }
        if (v instanceof Boolean || v instanceof Integer || v instanceof Long) { b.append(v.toString()); return; }
        if (v instanceof Number) {
            double d = ((Number) v).doubleValue();
            if (d == Math.rint(d) && Math.abs(d) < 1e15) b.append((long) d);
            else b.append(v.toString());
            return;
        }
        if (v instanceof Map) {
            b.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                if (!first) b.append(',');
                first = false;
                quote(b, String.valueOf(e.getKey()));
                b.append(':');
                w(b, e.getValue());
            }
            b.append('}');
            return;
        }
        if (v instanceof Iterable) {
            b.append('[');
            boolean first = true;
            for (Object x : (Iterable<?>) v) {
                if (!first) b.append(',');
                first = false;
                w(b, x);
            }
            b.append(']');
            return;
        }
        throw new JsonError("JSON: не умею писать " + v.getClass().getName());
    }

    private static void quote(StringBuilder b, String s) {
        b.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '"' || c == '\\') b.append('\\').append(c);
            else if (c == '\n') b.append("\\n");
            else if (c == '\r') b.append("\\r");
            else if (c == '\t') b.append("\\t");
            else if (c == '\b') b.append("\\b");
            else if (c == '\f') b.append("\\f");
            else if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
            else b.append(c);
        }
        b.append('"');
    }
}
