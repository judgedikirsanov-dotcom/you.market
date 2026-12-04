package io.github.judgedikirsanovdotcom.youmarket;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.Charset;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

/**
 * Http — разбор одного HTTP-запроса и запись одного ответа. Столько же, сколько
 * нужно странице: без куки, без постоянных соединений — ответили и закрыли.
 *
 * Тело запроса читается по Content-Length и не дальше предела (как в настольном
 * помощнике): страницам незачем присылать больше 64 КБ.
 */
public final class Http {

    private Http() {}

    public static final int MAX_HEAD = 16 * 1024;   // строка запроса и заголовки
    public static final int MAX_BODY = 64 * 1024;   // как в настольном помощнике
    public static final Charset UTF8 = Charset.forName("UTF-8");

    /** Разобранный запрос. Имена заголовков — в нижнем регистре. */
    public static final class Request {
        public String method = "";
        public String path = "";
        public Map<String, String> query = new LinkedHashMap<String, String>();
        public Map<String, String> headers = new LinkedHashMap<String, String>();
        public byte[] body = new byte[0];
        public boolean bodyOver = false;   // тело длиннее предела — помощник ответит отказом

        public String header(String name) { return headers.get(name.toLowerCase(Locale.ROOT)); }

        public String bodyText() { return new String(body, UTF8); }
    }

    /** Ответ: код, заголовки, тело. */
    public static final class Response {
        public int status;
        public Map<String, String> headers = new LinkedHashMap<String, String>();
        public byte[] body = new byte[0];

        public Response(int status, String contentType, byte[] body) {
            this.status = status;
            this.body = body == null ? new byte[0] : body;
            if (contentType != null) headers.put("Content-Type", contentType);
        }
    }

    public static Response json(int status, String json) {
        return new Response(status, "application/json; charset=utf-8", json.getBytes(UTF8));
    }

    public static Response html(int status, String html) {
        return new Response(status, "text/html; charset=utf-8", html.getBytes(UTF8));
    }

    // ---- разбор запроса ----------------------------------------------------------------

    /** null — соединение закрылось или мусор вместо начала запроса. */
    public static Request readRequest(InputStream in) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int p0 = 0, p1 = 0, p2 = 0;   // конец заголовков — четыре байта \r\n\r\n
        boolean found = false;
        while (head.size() < MAX_HEAD) {
            int c = in.read();
            if (c < 0) return null;
            head.write(c);
            if (p0 == '\r' && p1 == '\n' && p2 == '\r' && c == '\n') { found = true; break; }
            p0 = p1;
            p1 = p2;
            p2 = c;
        }
        if (!found) return null;
        String headText = new String(head.toByteArray(), UTF8);
        int split = headText.indexOf("\r\n\r\n");
        if (split < 0) return null;
        String[] lines = headText.substring(0, split).split("\r\n");
        if (lines.length == 0 || lines[0].isEmpty()) return null;
        Request r = new Request();
        String[] start = lines[0].split(" ");
        if (start.length < 3) return null;
        r.method = start[0];
        String target = start[1];
        int q = target.indexOf('?');
        if (q >= 0) {
            r.path = target.substring(0, q);
            parseQuery(target.substring(q + 1), r.query);
        } else r.path = target;
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            String name = lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = lines[i].substring(colon + 1).trim();
            r.headers.put(name, value);
        }
        long want = 0;
        try { want = Long.parseLong(r.header("content-length") == null ? "0" : r.header("content-length")); }
        catch (NumberFormatException ignored) { want = 0; }
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        long left = want;
        while (left > 0) {
            if (body.size() >= MAX_BODY) { r.bodyOver = true; break; }
            byte[] buf = new byte[(int) Math.min(8192, left)];
            int n = in.read(buf);
            if (n < 0) break;
            body.write(buf, 0, n);
            left -= n;
        }
        r.body = body.toByteArray();
        return r;
    }

    private static void parseQuery(String s, Map<String, String> out) {
        for (String pair : s.split("&")) {
            if (pair.isEmpty()) continue;
            int eq = pair.indexOf('=');
            String k = eq < 0 ? pair : pair.substring(0, eq);
            String v = eq < 0 ? "" : pair.substring(eq + 1);
            try { out.put(urlDecode(k), urlDecode(v)); }
            catch (IllegalArgumentException ignored) { /* мусорный %XX — пропускаем пару */ }
        }
    }

    static String urlDecode(String s) {
        try { return URLDecoder.decode(s.replace("+", "%20"), "UTF-8"); }
        catch (java.io.UnsupportedEncodingException e) { return s; }   // UTF-8 всегда есть
    }

    /** значение параметра адреса — как encodeURIComponent в JavaScript (UTF-8) */
    static String encode(String s) {
        StringBuilder b = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '-' || c == '_' || c == '.' || c == '!' || c == '~' || c == '*' || c == '\'' || c == '(' || c == ')'
                    || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) b.append(c);
            else if (c <= 0x7f) b.append('%').append(hex(c));
            else if (c < 0x800) b.append('%').append(hex((char) (0xC0 | (c >> 6)))).append('%').append(hex((char) (0x80 | (c & 0x3f))));
            else b.append('%').append(hex((char) (0xE0 | (c >> 12)))).append('%').append(hex((char) (0x80 | ((c >> 6) & 0x3f))))
                    .append('%').append(hex((char) (0x80 | (c & 0x3f))));
        }
        return b.toString();
    }

    private static String hex(char c) {
        return c < 0x10 ? "0" + Integer.toHexString(c) : Integer.toHexString(c).toUpperCase(Locale.ROOT);
    }

    // ---- запись ответа -----------------------------------------------------------------

    public static void writeResponse(OutputStream out, Response r) throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(r.status).append(' ').append(reason(r.status)).append("\r\n");
        boolean hasType = false;
        for (Map.Entry<String, String> e : r.headers.entrySet()) {
            head.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            if (e.getKey().equalsIgnoreCase("Content-Type")) hasType = true;
        }
        if (!hasType) head.append("Content-Type: application/octet-stream\r\n");
        head.append("Content-Length: ").append(r.body.length).append("\r\n");
        head.append("Cache-Control: no-store\r\n");
        head.append("Connection: close\r\n\r\n");
        out.write(head.toString().getBytes(UTF8));
        out.write(r.body);
        out.flush();
    }

    static String reason(int status) {
        switch (status) {
            case 200: return "OK";
            case 202: return "Accepted";
            case 204: return "No Content";
            case 400: return "Bad Request";
            case 403: return "Forbidden";
            case 404: return "Not Found";
            case 405: return "Method Not Allowed";
            case 413: return "Payload Too Large";
            case 415: return "Unsupported Media Type";
            case 500: return "Internal Server Error";
            default: return "Status";
        }
    }
}
