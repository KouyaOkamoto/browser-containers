package bridge;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.util.*;

/**
 * コンテナの作業フォルダーと、Javaから見えるフォルダーを、同じ中身に保つ。
 * Javaが書き込めるのは /files の下だけなので、先に写しておき、変わった分を書き戻す。
 */
class Mirror {
  record Stat(boolean isDir, long size, long modified, long seen) {
    boolean isSame(Stat now) {
      if (isDir || now.isDir) return isDir == now.isDir;
      // 調べたのと同じミリ秒に書かれたものは、更新日時では区別できないので、変わったとみなす
      return size == now.size && modified == now.modified && now.modified < seen;
    }
  }

  /** 実行環境が自分で使う場所。利用者のファイルとしては扱わない。 */
  static boolean isReserved(String path) { return path.matches("(\\.runtime|uploads|downloads)(/.*)?"); }

  private final File root;
  private Map<String, Stat> known = new TreeMap<>();

  Mirror(File root) { this.root = root; }

  synchronized void load() throws IOException {
    root.mkdirs();
    for (String entry : Native.tree()) {
      if (!isReserved(entry.substring(1))) copy(entry);
      else if (entry.startsWith("d")) System.err.println("Javaからは使えない名前のフォルダーです: " + entry.substring(1));
    }
    known = scan();
    write();
  }

  /** プログラムが終わった後に、別のJVMから続きを保存できるように、今の状態を書いておく。 */
  private void write() throws IOException {
    StringBuilder lines = new StringBuilder();
    known.forEach((path, stat) -> lines.append(stat.isDir ? 'd' : 'f').append(' ').append(stat.size).append(' ')
        .append(stat.modified).append(' ').append(stat.seen).append(' ').append(path).append('\n'));
    Files.writeString(state().toPath(), lines);
  }

  void restore() throws IOException {
    if (!state().exists()) return;
    for (String line : Files.readAllLines(state().toPath())) {
      String[] parts = line.split(" ", 5);
      known.put(parts[4], new Stat(parts[0].equals("d"), Long.parseLong(parts[1]), Long.parseLong(parts[2]), Long.parseLong(parts[3])));
    }
  }

  private File state() { return new File(root, ".runtime/known"); }

  /** コンテナの側で変わったものを写す。 */
  synchronized void refresh() {
    for (String entry : Native.changes()) {
      String path = entry.substring(1);
      if (isReserved(path)) continue;
      File file = new File(root, path);
      // Javaの側でも変わっていれば、そちらを残す
      if (file.exists() && known.containsKey(path) && !known.get(path).isSame(stat(file))) continue;
      try {
        copy(entry);
      } catch (IOException error) {
        System.err.println("ファイルを写せません: " + path + "（" + error + "）");
      }
      if (file.exists()) known.put(path, stat(file));
      else known.keySet().removeIf(key -> key.equals(path) || key.startsWith(path + "/"));
    }
  }

  private void copy(String entry) throws IOException {
    File file = new File(root, entry.substring(1));
    char type = entry.charAt(0);
    if (file.exists() && (type == '-' || file.isDirectory() != (type == 'd'))) delete(file);
    if (type == 'd') file.mkdirs();
    if (type != 'f') return;
    file.getParentFile().mkdirs();
    Files.write(file.toPath(), Native.read(entry.substring(1)));
    // 直後に書き換えられても区別できるよう、写したものの更新日時は少し前にする
    file.setLastModified(System.currentTimeMillis() - 2000);
  }

  private static void delete(File file) {
    File[] children = file.listFiles();
    if (children != null) for (File child : children) delete(child);
    file.delete();
  }

  private static Stat stat(File file) {
    boolean isDir = file.isDirectory();
    return new Stat(isDir, isDir ? 0 : file.length(), isDir ? 0 : file.lastModified(), System.currentTimeMillis());
  }

  private Map<String, Stat> scan() {
    Map<String, Stat> found = new TreeMap<>();
    scan(root, "", found);
    return found;
  }

  private static void scan(File directory, String prefix, Map<String, Stat> found) {
    File[] children = directory.listFiles();
    if (children == null) return;
    for (File child : children) {
      if (isReserved(prefix + child.getName())) continue;
      Stat stat = stat(child);
      found.put(prefix + child.getName(), stat);
      if (stat.isDir) scan(child, prefix + child.getName() + "/", found);
    }
  }

  /** Javaの側で変わったものを、コンテナに書き戻す。 */
  synchronized void save() {
    Map<String, Stat> now = scan();
    Set<String> removed = new TreeSet<>();
    for (var entry : known.entrySet()) {
      Stat current = now.get(entry.getKey());
      if (current == null || current.isDir != entry.getValue().isDir) removed.add(entry.getKey());
    }
    for (String path : removed) {
      int parent = path.lastIndexOf('/');
      if (parent < 0 || !removed.contains(path.substring(0, parent))) Native.remove(path);
    }
    for (var entry : now.entrySet()) {
      String path = entry.getKey();
      Stat before = known.get(path);
      if (before != null && before.isSame(entry.getValue())) continue;
      try {
        if (entry.getValue().isDir) Native.mkdir(path);
        else Native.write(path, Files.readAllBytes(new File(root, path).toPath()));
      } catch (IOException error) {
        System.err.println("ファイルを保存できません: " + path + "（" + error + "）");
      }
    }
    known = now;
  }
}
