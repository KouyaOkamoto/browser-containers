package bridge;

import java.io.*;
import java.lang.reflect.InvocationTargetException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.tools.*;

/** ソースを受け取るたびに、メモリの中でコンパイルして main を呼ぶ。JVMは起動したままにする。 */
public class Launcher {
  public static void main(String[] args) throws Exception {
    System.setOut(new PrintStream(new Console(false), true, "UTF-8"));
    System.setErr(new PrintStream(new Console(true), true, "UTF-8"));
    URL.setURLStreamHandlerFactory(protocol -> protocol.equals("http") ? new Http() : null);
    new File(System.getProperty("user.dir")).mkdirs();
    Native.mark("JVMの起動");
    while (true) {
      String[] sources = Native.sources();
      Map<String, byte[]> classes = compile(sources);
      if (classes == null) { Native.mark("コンパイルの失敗"); continue; }
      Native.mark("コンパイル");
      String main = sources[0].replace(".java", "");
      Thread thread = new Thread(() -> run(classes, main), "main");
      thread.start();
    }
  }

  static void run(Map<String, byte[]> classes, String main) {
    try {
      ClassLoader loader = new Classes(classes);
      Thread.currentThread().setContextClassLoader(loader);
      loader.loadClass(main).getMethod("main", String[].class).invoke(null, (Object) new String[0]);
    } catch (InvocationTargetException error) {
      error.getCause().printStackTrace();
    } catch (ReflectiveOperationException error) {
      System.err.println(main + " に public static void main(String[] args) がありません");
    }
  }

  /** @return クラス名と中身。書き間違いがあれば、それを表示して null */
  static Map<String, byte[]> compile(String[] sources) {
    List<JavaFileObject> files = new ArrayList<>();
    for (int i = 0; i < sources.length; i += 2) files.add(new Source(sources[i], sources[i + 1]));
    Map<String, ByteArrayOutputStream> outputs = new HashMap<>();
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    DiagnosticCollector<JavaFileObject> problems = new DiagnosticCollector<>();
    var manager = new ForwardingJavaFileManager<>(compiler.getStandardFileManager(problems, null, StandardCharsets.UTF_8)) {
      @Override public JavaFileObject getJavaFileForOutput(Location l, String name, JavaFileObject.Kind kind, FileObject f) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        outputs.put(name, output);
        return new SimpleJavaFileObject(URI.create("mem:///" + name.replace('.', '/') + kind.extension), kind) {
          @Override public OutputStream openOutputStream() { return output; }
        };
      }
    };
    List<String> options = List.of("-proc:none", "-cp", System.getProperty("java.class.path"));
    boolean isOk = compiler.getTask(null, manager, problems, options, null, files).call();
    for (var problem : problems.getDiagnostics()) {
      if (problem.getKind() != Diagnostic.Kind.ERROR) continue;
      String file = problem.getSource() == null ? "" : problem.getSource().getName().substring(1) + ":" + problem.getLineNumber() + ": ";
      System.err.println(file + problem.getMessage(Locale.JAPANESE));
    }
    if (!isOk) return null;
    Map<String, byte[]> classes = new HashMap<>();
    outputs.forEach((name, output) -> classes.put(name, output.toByteArray()));
    return classes;
  }

  static class Source extends SimpleJavaFileObject {
    final String text;
    Source(String name, String text) { super(URI.create("string:///" + name), Kind.SOURCE); this.text = text; }
    @Override public CharSequence getCharContent(boolean ignored) { return text; }
  }

  static class Classes extends ClassLoader {
    final Map<String, byte[]> classes;
    Classes(Map<String, byte[]> classes) { super(Launcher.class.getClassLoader()); this.classes = classes; }
    @Override protected Class<?> findClass(String name) throws ClassNotFoundException {
      byte[] bytes = classes.get(name);
      if (bytes == null) throw new ClassNotFoundException(name);
      return defineClass(name, bytes, 0, bytes.length);
    }
  }

  static class Console extends ByteArrayOutputStream {
    final boolean isError;
    Console(boolean isError) { this.isError = isError; }
    @Override public synchronized void flush() {
      // 文字の途中で切れないように、行の終わりまで待つ
      if (count == 0 || buf[count - 1] != '\n') return;
      Native.print(new String(buf, 0, count, StandardCharsets.UTF_8), isError);
      reset();
    }
  }

  /** new URL("http://...") での通信を、JavaScriptの fetch に渡す。 */
  static class Http extends URLStreamHandler {
    @Override protected URLConnection openConnection(URL url) { return new Connection(url); }
  }

  static class Connection extends HttpURLConnection {
    final ByteArrayOutputStream request = new ByteArrayOutputStream();
    byte[] response;
    Connection(URL url) { super(url); }
    @Override public void disconnect() {}
    @Override public boolean usingProxy() { return false; }
    @Override public OutputStream getOutputStream() {
      if (method.equals("GET")) method = "POST";
      return request;
    }
    @Override public void connect() throws IOException {
      if (connected) return;
      StringBuilder headers = new StringBuilder();
      getRequestProperties().forEach((name, values) -> headers.append(name).append(": ").append(String.join(", ", values)).append('\n'));
      synchronized (Launcher.class) {
        responseCode = Native.fetch(url.toString(), method, headers.toString(), request.toByteArray());
        response = Native.fetched();
      }
      if (responseCode == 0) throw new ConnectException("Connection refused: " + url.getAuthority());
      connected = true;
    }
    @Override public int getResponseCode() throws IOException { connect(); return responseCode; }
    @Override public InputStream getInputStream() throws IOException {
      connect();
      if (responseCode >= 400) throw new IOException("Server returned HTTP response code: " + responseCode + " for URL: " + url);
      return new ByteArrayInputStream(response);
    }
    @Override public InputStream getErrorStream() { return responseCode >= 400 ? new ByteArrayInputStream(response) : null; }
  }
}
