package io.github.judgedikirsanovdotcom.youmarket;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * ServerLoop — приёмная локального помощника: слушает 127.0.0.1:8765, каждое
 * соединение — один запрос и один ответ. Работает и на Android (сервис), и на
 * обычной Java (тесты гоняют этот же класс с обходом-подделкой).
 */
public final class ServerLoop implements Runnable {

    private final int port;
    private final HelperCore core;
    private final Thread thread;
    private final AtomicBoolean running = new AtomicBoolean(false);
    private volatile ServerSocket server;

    public ServerLoop(int port, HelperCore core) {
        this.port = port;
        this.core = core;
        this.thread = new Thread(this, "you-market-helper-server");
    }

    public int port() { return port; }

    public void start() throws IOException {
        // только петля: снаружи помощник не виден, страница зовёт его с этого же устройства
        server = new ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"));
        running.set(true);
        thread.setDaemon(true);
        thread.start();
    }

    public void stop() {
        running.set(false);
        try { if (server != null) server.close(); }
        catch (IOException ignored) { }
        thread.interrupt();
    }

    @Override
    public void run() {
        while (running.get()) {
            Socket socket = null;
            try {
                socket = server.accept();
            } catch (IOException e) {
                if (!running.get()) break;
                // ошибка приёма (например, исчерпаны дескрипторы) не должна крутить цикл вхолостую
                try { Thread.sleep(200); }
                catch (InterruptedException ie) { break; }
            }
            final Socket s = socket;
            Thread t = new Thread(new Runnable() {
                public void run() { serve(s); }
            }, "you-market-helper-conn");
            t.setDaemon(true);
            t.start();
        }
    }

    private void serve(Socket socket) {
        try {
            socket.setSoTimeout(15000);
            InputStream in = socket.getInputStream();
            OutputStream out = socket.getOutputStream();
            Http.Request request = Http.readRequest(in);
            Http.Response response;
            if (request == null) response = Http.json(400, "{\"error\":\"не понял запрос\"}");
            else {
                try { response = core.handle(request); }
                catch (Exception e) { response = Http.json(500, "{\"error\":\"помощник: ошибка «" + String.valueOf(e.getMessage()).replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", " ").replace("\r", " ") + "\"}"); }
            }
            Http.writeResponse(out, response);
        } catch (IOException ignored) {
            // соединение оборвалось — следующая страница придёт новым
        } finally {
            try { socket.close(); }
            catch (IOException ignored) { }
        }
    }
}
