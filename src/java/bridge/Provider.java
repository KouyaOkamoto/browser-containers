package bridge;

import com.sun.net.httpserver.*;
import com.sun.net.httpserver.Authenticator;
import com.sun.net.httpserver.spi.HttpServerProvider;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.concurrent.Executor;

/** Java標準の HttpServer の中身。ポートを開く代わりに、JavaScriptからリクエストを受け取る。 */
public class Provider extends HttpServerProvider {
  @Override public HttpServer createHttpServer(InetSocketAddress address, int backlog) { return new Server(address); }
  @Override public HttpsServer createHttpsServer(InetSocketAddress address, int backlog) {
    throw new UnsupportedOperationException("HTTPSのサーバーには対応していません。HttpServer を使ってください");
  }

  private static class Server extends HttpServer {
    private InetSocketAddress address;
    private Executor executor;
    private boolean isStarted;
    private final Map<String, Context> contexts = Collections.synchronizedMap(
        new TreeMap<>(Comparator.comparing(String::length).reversed().thenComparing(path -> path)));

    Server(InetSocketAddress address) { this.address = address; }
    @Override public void bind(InetSocketAddress address, int backlog) { this.address = address; }
    @Override public void start() {
      if (isStarted || address == null) throw new IllegalStateException("server in wrong state");
      isStarted = true;
      new Thread(this::loop, "HTTP-Dispatcher").start();
    }
    @Override public void setExecutor(Executor executor) { this.executor = executor; }
    @Override public Executor getExecutor() { return executor; }
    @Override public void stop(int delay) {}
    @Override public HttpContext createContext(String path, HttpHandler handler) {
      if (!path.startsWith("/")) throw new IllegalArgumentException("Illegal value for path or protocol");
      Context context = new Context(this, path, handler);
      if (contexts.putIfAbsent(path, context) != null) throw new IllegalArgumentException("cannot add context to list");
      return context;
    }
    @Override public HttpContext createContext(String path) { return createContext(path, null); }
    @Override public void removeContext(String path) {
      if (contexts.remove(path) == null) throw new IllegalArgumentException("element not found in list");
    }
    @Override public void removeContext(HttpContext context) { removeContext(context.getPath()); }
    @Override public InetSocketAddress getAddress() { return address; }

    private void loop() {
      int port = address.getPort();
      Native.listening(port);
      while (true) {
        String request = Native.next(port);
        if (request == null) return;
        Launcher.mirror.refresh();
        String[] lines = request.split("\n");
        int id = Integer.parseInt(lines[0]);
        byte[] body = Native.body(id);
        Runnable action = () -> handle(id, lines, body);
        if (executor != null) executor.execute(action);
        else action.run();
      }
    }

    private void handle(int id, String[] lines, byte[] body) {
      URI uri = URI.create(lines[2]);
      Context context = null;
      synchronized (contexts) {
        for (Context candidate : contexts.values()) {
          if (uri.getPath().startsWith(candidate.path)) { context = candidate; break; }
        }
      }
      if (context == null || context.handler == null) {
        Native.reply(id, 404, "Content-Type: text/html\n", "<h1>404 Not Found</h1>No context found for request".getBytes());
        return;
      }
      Exchange exchange = new Exchange(id, context, uri, lines, body);
      try {
        List<Filter> filters = new ArrayList<>(context.filters);
        new Filter.Chain(filters, context.handler).doFilter(exchange);
        if (exchange.status != -1) exchange.finish();
      } catch (Throwable error) {
        Launcher.printError(error);
        exchange.status = 500;
        exchange.output.reset();
        exchange.finish();
      }
      Launcher.mirror.save(); // 応答の後に書いたもの
    }
  }

  private static class Context extends HttpContext {
    private final Server server;
    private final String path;
    private HttpHandler handler;
    private final Map<String, Object> attributes = new HashMap<>();
    private final List<Filter> filters = new LinkedList<>();
    private Authenticator authenticator;

    Context(Server server, String path, HttpHandler handler) { this.server = server; this.path = path; this.handler = handler; }
    @Override public HttpHandler getHandler() { return handler; }
    @Override public void setHandler(HttpHandler handler) { this.handler = handler; }
    @Override public String getPath() { return path; }
    @Override public HttpServer getServer() { return server; }
    @Override public Map<String, Object> getAttributes() { return attributes; }
    @Override public List<Filter> getFilters() { return filters; }
    @Override public Authenticator getAuthenticator() { return authenticator; }
    @Override public Authenticator setAuthenticator(Authenticator value) {
      throw new UnsupportedOperationException("setAuthenticator には対応していません");
    }
  }

  private static class Exchange extends HttpExchange {
    private final int id;
    private final Context context;
    private final URI uri;
    private final String method;
    private final Headers requestHeaders = new Headers();
    private final Headers responseHeaders = new Headers();
    private InputStream input;
    private final ByteArrayOutputStream output = new ByteArrayOutputStream() { @Override public void close() { finish(); } };
    private OutputStream stream = output;
    private int status = -1;
    private boolean isDone;

    Exchange(int id, Context context, URI uri, String[] lines, byte[] body) {
      this.id = id;
      this.context = context;
      this.uri = uri;
      method = lines[1];
      input = new ByteArrayInputStream(body);
      for (int i = 3; i < lines.length; i++) {
        int at = lines[i].indexOf(": ");
        requestHeaders.add(lines[i].substring(0, at), lines[i].substring(at + 2));
      }
    }

    private synchronized void finish() {
      if (isDone || status == -1) return;
      isDone = true;
      Launcher.mirror.save();
      StringBuilder headers = new StringBuilder();
      responseHeaders.forEach((name, values) -> values.forEach(value -> headers.append(name).append(": ").append(value).append('\n')));
      Native.reply(id, status, headers.toString(), output.toByteArray());
    }

    @Override public void sendResponseHeaders(int status, long length) throws IOException {
      if (this.status != -1) throw new IOException("headers already sent");
      this.status = status;
      if (length == -1) finish();
    }
    @Override public void close() { finish(); }
    @Override public Headers getRequestHeaders() { return requestHeaders; }
    @Override public Headers getResponseHeaders() { return responseHeaders; }
    @Override public URI getRequestURI() { return uri; }
    @Override public String getRequestMethod() { return method; }
    @Override public HttpContext getHttpContext() { return context; }
    @Override public InputStream getRequestBody() { return input; }
    @Override public OutputStream getResponseBody() { return stream; }
    @Override public InetSocketAddress getRemoteAddress() { return new InetSocketAddress(InetAddress.getLoopbackAddress(), 0); }
    @Override public InetSocketAddress getLocalAddress() { return context.server.address; }
    @Override public int getResponseCode() { return status; }
    @Override public String getProtocol() { return "HTTP/1.1"; }
    @Override public Object getAttribute(String name) { return context.attributes.get(name); }
    @Override public void setAttribute(String name, Object value) { context.attributes.put(name, value); }
    @Override public void setStreams(InputStream input, OutputStream output) {
      if (input != null) this.input = input;
      if (output != null) stream = output;
    }
    @Override public HttpPrincipal getPrincipal() { return null; }
  }
}
