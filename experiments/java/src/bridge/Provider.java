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
  public HttpServer createHttpServer(InetSocketAddress a, int backlog) { return new Server(a); }
  public HttpsServer createHttpsServer(InetSocketAddress a, int backlog) { throw new UnsupportedOperationException(); }
  static class Server extends HttpServer {
    InetSocketAddress address; Executor executor; final Map<String, Context> contexts = new TreeMap<>(Comparator.comparing(String::length).reversed().thenComparing(x -> x));
    Server(InetSocketAddress a) { address = a; }
    public void bind(InetSocketAddress a, int b) { address = a; }
    public void start() { Thread t = new Thread(this::loop, "http"); t.start(); }
    public void setExecutor(Executor e) { executor = e; }
    public Executor getExecutor() { return executor; }
    public void stop(int d) {}
    public HttpContext createContext(String p, HttpHandler h) { Context c = new Context(this, p); c.setHandler(h); contexts.put(p, c); return c; }
    public HttpContext createContext(String p) { return createContext(p, null); }
    public void removeContext(String p) { contexts.remove(p); }
    public void removeContext(HttpContext c) { contexts.remove(c.getPath()); }
    public InetSocketAddress getAddress() { return address; }
    void loop() {
      Native.listening(address.getPort());
      while (true) {
        String request = Native.next(address.getPort());
        if (request == null) return;
        String[] head = request.split("\n");
        byte[] body = Native.body(Integer.parseInt(head[0]));
        Runnable r = () -> handle(Integer.parseInt(head[0]), head, body);
        if (executor != null) executor.execute(r); else r.run();
      }
    }
    void handle(int id, String[] head, byte[] body) {
      URI uri = URI.create(head[2]);
      Context c = contexts.values().stream().filter(x -> uri.getPath().startsWith(x.getPath())).findFirst().orElse(null);
      if (c == null) { Native.reply(id, 404, "", "<h1>404 Not Found</h1>No context found for request".getBytes()); return; }
      Exchange e = new Exchange(id, c, uri, head, body);
      try { new Filter.Chain(c.getFilters(), c.getHandler()).doFilter(e); }
      catch (Throwable t) { t.printStackTrace(); if (!e.done) Native.reply(id, 500, "", new byte[0]); }
    }
  }
  static class Context extends HttpContext {
    final Server server; final String path; HttpHandler handler; final Map<String, Object> attributes = new HashMap<>(); final List<Filter> filters = new LinkedList<>(); Authenticator auth;
    Context(Server s, String p) { server = s; path = p; }
    public HttpHandler getHandler() { return handler; }
    public void setHandler(HttpHandler h) { handler = h; }
    public String getPath() { return path; }
    public HttpServer getServer() { return server; }
    public Map<String, Object> getAttributes() { return attributes; }
    public List<Filter> getFilters() { return filters; }
    public Authenticator setAuthenticator(Authenticator a) { Authenticator o = auth; auth = a; return o; }
    public Authenticator getAuthenticator() { return auth; }
  }
  static class Exchange extends HttpExchange {
    final int id; final Context c; final URI uri; final String method; final Headers in = new Headers(), out = new Headers(); InputStream input; int status = -1; boolean done; long length;
    OutputStream output = new ByteArrayOutputStream() { public void close() { finish(); } };
    final ByteArrayOutputStream buffer = (ByteArrayOutputStream) output;
    Exchange(int id, Context c, URI uri, String[] head, byte[] body) {
      this.id = id; this.c = c; this.uri = uri; method = head[1]; input = new ByteArrayInputStream(body);
      for (int i = 3; i < head.length; i++) { int k = head[i].indexOf(": "); in.add(head[i].substring(0, k), head[i].substring(k + 2)); }
    }
    void finish() {
      if (done) return; done = true;
      StringBuilder h = new StringBuilder();
      out.forEach((k, vs) -> vs.forEach(v -> h.append(k).append(": ").append(v).append("\n")));
      Native.reply(id, status, h.toString(), buffer.toByteArray());
    }
    public Headers getRequestHeaders() { return in; }
    public Headers getResponseHeaders() { return out; }
    public URI getRequestURI() { return uri; }
    public String getRequestMethod() { return method; }
    public HttpContext getHttpContext() { return c; }
    public void close() { finish(); }
    public InputStream getRequestBody() { return input; }
    public OutputStream getResponseBody() { return output; }
    public void sendResponseHeaders(int s, long l) { status = s; length = l; if (l == -1) finish(); }
    public InetSocketAddress getRemoteAddress() { return new InetSocketAddress(InetAddress.getLoopbackAddress(), 0); }
    public int getResponseCode() { return status; }
    public InetSocketAddress getLocalAddress() { return c.server.address; }
    public String getProtocol() { return "HTTP/1.1"; }
    public Object getAttribute(String n) { return c.attributes.get(n); }
    public void setAttribute(String n, Object v) { c.attributes.put(n, v); }
    public void setStreams(InputStream i, OutputStream o) { if (i != null) input = i; if (o != null) output = o; }
    public HttpPrincipal getPrincipal() { return null; }
  }
}
