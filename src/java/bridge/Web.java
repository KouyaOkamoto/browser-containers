package bridge;

import java.io.*;
import java.net.*;
import java.util.*;

/** ほかのサーバーへの通信を、JavaScriptの fetch に渡す。 */
class Web {
  record Reply(int status, Map<String, List<String>> headers, byte[] body) {}

  static Reply fetch(String url, String method, Map<String, List<String>> headers, byte[] body) throws ConnectException {
    StringBuilder lines = new StringBuilder();
    headers.forEach((name, values) -> lines.append(name).append(": ").append(String.join(", ", values)).append('\n'));
    int id = Native.fetch(url, method, lines.toString(), body);
    Reply reply = new Reply(Native.fetchedStatus(id), parse(Native.fetchedHeaders(id)), Native.fetchedBody(id));
    if (reply.status == 0) throw new ConnectException("Connection refused: " + URI.create(url).getAuthority());
    return reply;
  }

  private static Map<String, List<String>> parse(String lines) {
    Map<String, List<String>> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
    for (String line : lines.split("\n")) {
      int at = line.indexOf(": ");
      if (at > 0) headers.computeIfAbsent(line.substring(0, at), name -> new ArrayList<>()).add(line.substring(at + 2));
    }
    return headers;
  }

  /** new URL("http://...") の中身。 */
  static class Handler extends URLStreamHandler {
    private final int port;
    Handler(int port) { this.port = port; }
    @Override protected int getDefaultPort() { return port; }
    @Override protected URLConnection openConnection(URL url) { return new Connection(url); }
    @Override protected URLConnection openConnection(URL url, Proxy proxy) { return new Connection(url); }
  }

  static class Connection extends HttpURLConnection {
    private final ByteArrayOutputStream request = new ByteArrayOutputStream();
    private Map<String, List<String>> sent = Map.of();
    private Reply reply;

    Connection(URL url) { super(url); }
    @Override public void disconnect() {}
    @Override public boolean usingProxy() { return false; }

    @Override public OutputStream getOutputStream() throws IOException {
      if (!doOutput) throw new ProtocolException("cannot write to a URLConnection if doOutput=false - call setDoOutput(true)");
      if (method.equals("GET")) method = "POST";
      return request;
    }

    @Override public void connect() {
      if (!connected) sent = getRequestProperties();
      connected = true;
    }

    private Reply reply() throws IOException {
      if (reply == null) {
        connect();
        reply = fetch(url.toString(), method, sent, request.toByteArray());
        responseCode = reply.status;
      }
      return reply;
    }

    @Override public int getResponseCode() throws IOException { return reply().status; }
    @Override public InputStream getInputStream() throws IOException {
      if (reply().status == 404) throw new FileNotFoundException(url.toString());
      if (reply().status >= 400) throw new IOException("Server returned HTTP response code: " + reply.status + " for URL: " + url);
      return new ByteArrayInputStream(reply.body);
    }
    @Override public InputStream getErrorStream() {
      return reply != null && reply.status >= 400 ? new ByteArrayInputStream(reply.body) : null;
    }
    @Override public Map<String, List<String>> getHeaderFields() {
      try { return Collections.unmodifiableMap(reply().headers); } catch (IOException error) { return Map.of(); }
    }
    @Override public String getHeaderField(String name) {
      List<String> values = name == null ? null : getHeaderFields().get(name);
      return values == null ? null : values.get(values.size() - 1);
    }
  }
}
