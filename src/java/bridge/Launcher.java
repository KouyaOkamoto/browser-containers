package bridge;

import java.io.*;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import java.util.regex.*;
import java.util.stream.Stream;
import javax.tools.*;

/** JVMの入口。頼まれるたびに、ソースのコンパイルと main の呼び出しを行う。JVMは起動したままにする。 */
public class Launcher {
  static final Mirror mirror = new Mirror(new File(System.getProperty("user.dir")));

  /** @param args 前のプログラムが書いたファイルを保存するだけなら "save" */
  public static void main(String[] args) {
    try {
      launch(args);
    } catch (Throwable error) {
      error.printStackTrace();
      System.exit(1);
    }
  }

  private static void launch(String[] args) throws Exception {
    if (args.length > 0) {
      mirror.restore();
      mirror.save();
      return;
    }
    System.setOut(new PrintStream(new Console(false), true, "UTF-8"));
    System.setErr(new PrintStream(new Console(true), true, "UTF-8"));
    setEnvironment(Native.environment());
    URL.setURLStreamHandlerFactory(protocol -> switch (protocol) {
      case "http" -> new Web.Handler(80);
      case "https" -> new Web.Handler(443);
      default -> null;
    });
    File temporary = new File(".runtime/tmp").getAbsoluteFile();
    temporary.mkdirs();
    System.setProperty("java.io.tmpdir", temporary.getPath());
    mirror.load();
    while (true) {
      String[] command = Native.command();
      mirror.refresh();
      String[] rest = Arrays.copyOfRange(command, 1, command.length);
      switch (command[0]) {
        case "javac" -> {
          int code = ToolProvider.getSystemJavaCompiler().run(null, System.out, System.err, withClassPath(rest));
          if (code != 0) System.exit(1);
          return;
        }
        case "run" -> {
          Runnable action = prepare(rest, ok -> { if (!ok) System.exit(1); });
          if (action == null) System.exit(1);
          action.run();
          return; // ほかのスレッドが動いていれば、JVMはその終わりを待つ
        }
        default -> start(rest);
      }
    }
  }

  private static void start(String[] args) {
    Runnable action = prepare(args, ok -> {
      mirror.save();
      Native.done(ok);
    });
    if (action == null) Native.done(false);
    else new Thread(action, "main").start();
  }

  private interface Result { void accept(boolean isOk); }

  /** @param args Main.java（コンパイルから始める）か Main（.class を使う）と、main に渡す引数。 @return 書き間違いがあれば null */
  private static Runnable prepare(String[] args, Result onEnd) {
    try {
      String name = args[0];
      Map<String, byte[]> classes = Map.of();
      List<File> jars = jars();
      if (name.endsWith(".java")) {
        classes = compile(name, jars);
        if (classes == null) return null;
        name = className(Files.readString(Path.of(name)), new File(name).getName().replaceFirst("\\.java$", ""));
      }
      List<URL> urls = new ArrayList<>();
      for (String directory : List.of("", "src/main/resources")) {
        File file = new File(directory).getAbsoluteFile();
        if (file.isDirectory()) urls.add(file.toURI().toURL());
      }
      for (File jar : jars) urls.add(jar.getAbsoluteFile().toURI().toURL());
      ClassLoader loader = new AppLoader(classes, urls.toArray(new URL[0]));
      String main = name;
      return () -> {
        try {
          Thread.currentThread().setContextClassLoader(loader);
          loader.loadClass(main).getMethod("main", String[].class)
              .invoke(null, (Object) Arrays.copyOfRange(args, 1, args.length));
          onEnd.accept(true);
        } catch (InvocationTargetException error) {
          System.err.print("Exception in thread \"main\" ");
          printError(error.getCause());
          onEnd.accept(false);
        } catch (ClassNotFoundException error) {
          System.err.println("クラスが見つかりません: " + error.getMessage() + "（先に javac でコンパイルするか、" + main + ".java を指定してください）");
          onEnd.accept(false);
        } catch (Throwable error) {
          System.err.println(main + " に public static void main(String[] args) がありません（" + error + "）");
          onEnd.accept(false);
        }
      };
    } catch (IOException error) {
      System.err.println("読み込めません: " + error);
      return null;
    }
  }

  private static String className(String source, String name) {
    Matcher found = Pattern.compile("^\\s*package\\s+([\\w.]+)\\s*;", Pattern.MULTILINE).matcher(source);
    return found.find() ? found.group(1) + "." + name : name;
  }

  private static List<File> jars() {
    File[] found = new File("lib").getAbsoluteFile().listFiles((directory, name) -> name.endsWith(".jar"));
    return found == null ? List.of() : Arrays.stream(found).sorted().toList();
  }

  /** -cp が書かれていなければ、作業フォルダーと lib/ のjarから探すようにする。 */
  private static String[] withClassPath(String[] args) {
    if (Arrays.stream(args).anyMatch(arg -> arg.matches("-cp|-classpath|--class-path"))) return args;
    List<String> words = new ArrayList<>(List.of("-cp", classPath(jars())));
    words.addAll(Arrays.asList(args));
    return words.toArray(new String[0]);
  }

  private static String classPath(List<File> jars) {
    return String.join(":", Stream.concat(Stream.of("."), jars.stream().map(File::getPath)).toList());
  }

  /** 作業フォルダーの .java をすべてコンパイルする。 @return クラス名と中身。書き間違いがあれば、それを表示して null */
  private static Map<String, byte[]> compile(String main, List<File> jars) throws IOException {
    Path root = Path.of("").toAbsolutePath();
    List<File> sources = new ArrayList<>();
    sources.add(new File(main));
    try (Stream<Path> paths = Files.walk(root)) {
      paths.map(path -> root.relativize(path).toString())
          .filter(path -> path.endsWith(".java") && !path.equals(main) && !path.matches("(target|build|src/test)/.*"))
          .filter(path -> !Mirror.isReserved(path)).sorted().forEach(path -> sources.add(new File(path)));
    }
    Map<String, ByteArrayOutputStream> outputs = new HashMap<>();
    JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
    StandardJavaFileManager files = compiler.getStandardFileManager(null, null, StandardCharsets.UTF_8);
    var manager = new ForwardingJavaFileManager<>(files) {
      @Override public JavaFileObject getJavaFileForOutput(Location l, String name, JavaFileObject.Kind kind, FileObject f) {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        outputs.put(name, output);
        return new SimpleJavaFileObject(URI.create("mem:///" + name.replace('.', '/') + kind.extension), kind) {
          @Override public OutputStream openOutputStream() { return output; }
        };
      }
    };
    PrintWriter messages = new PrintWriter(System.err, true);
    boolean isOk = compiler.getTask(messages, manager, null, List.of("-proc:none", "-nowarn", "-XDsuppressNotes", "-cp", classPath(jars)),
        null, files.getJavaFileObjectsFromFiles(sources)).call();
    if (!isOk) return null;
    Map<String, byte[]> classes = new HashMap<>();
    outputs.forEach((name, output) -> classes.put(name, output.toByteArray()));
    return classes;
  }

  /** 利用者のコードより下の、この仕組みの呼び出しは見せない。 */
  static void printError(Throwable error) {
    for (Throwable e = error; e != null; e = e.getCause() == e ? null : e.getCause()) {
      StackTraceElement[] trace = e.getStackTrace();
      int end = 0;
      while (end < trace.length && !trace[end].getClassName().matches("bridge\\.(Launcher|Provider).*")) end++;
      while (end > 0 && trace[end - 1].getClassName().matches("(com\\.sun\\.net\\.httpserver|java\\.lang\\.(reflect|invoke)|jdk\\.internal)\\..*")) end--;
      e.setStackTrace(Arrays.copyOf(trace, end));
    }
    error.printStackTrace();
    String message = String.valueOf(error.getMessage());
    if ((error instanceof FileNotFoundException || error instanceof NoSuchFileException)
        && message.startsWith("/") && !message.startsWith(System.getProperty("user.dir"))) {
      System.err.println("→ Javaから見えるのは、作業フォルダーの中だけです。\"data/memo.txt\" のように / から始めずに書いてください");
    }
  }

  /** System.getenv の中身を、コンテナの環境変数にする。 */
  private static void setEnvironment(String[] pairs) {
    Map<String, String> environment = new LinkedHashMap<>();
    for (int i = 0; i < pairs.length; i += 2) environment.put(pairs[i], pairs[i + 1]);
    try {
      Field access = sun.misc.Unsafe.class.getDeclaredField("theUnsafe");
      access.setAccessible(true);
      sun.misc.Unsafe unsafe = (sun.misc.Unsafe) access.get(null);
      Field field = Class.forName("java.lang.ProcessEnvironment").getDeclaredField("theUnmodifiableEnvironment");
      unsafe.putObject(unsafe.staticFieldBase(field), unsafe.staticFieldOffset(field), Collections.unmodifiableMap(environment));
    } catch (Throwable error) {
      System.err.println("環境変数を渡せません: " + error);
    }
  }

  /** 出力をすぐにJavaScriptへ渡す。 */
  private static class Console extends OutputStream {
    private final boolean isError;
    Console(boolean isError) { this.isError = isError; }
    @Override public void write(int value) { write(new byte[] { (byte) value }, 0, 1); }
    @Override public void write(byte[] bytes, int offset, int length) {
      Native.print(new String(bytes, offset, length, StandardCharsets.UTF_8), isError);
    }
  }
}
