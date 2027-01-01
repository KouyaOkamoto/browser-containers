package bridge;

import java.io.*;
import java.net.URL;
import java.net.URLClassLoader;
import java.util.Map;

/** 利用者のクラスと、lib/ のjarを読み込む。起動し直すたびに新しく作るので、static の値も最初に戻る。 */
class AppLoader extends URLClassLoader {
  private final Map<String, byte[]> compiled;

  AppLoader(Map<String, byte[]> compiled, URL[] urls) {
    super(urls, AppLoader.class.getClassLoader());
    this.compiled = compiled;
  }

  @Override protected Class<?> findClass(String name) throws ClassNotFoundException {
    byte[] bytes = compiled.get(name);
    if (bytes == null) {
      try (InputStream input = getResourceAsStream(name.replace('.', '/') + ".class")) {
        if (input == null) throw new ClassNotFoundException(name);
        bytes = input.readAllBytes();
      } catch (IOException error) {
        throw new ClassNotFoundException(name, error);
      }
    }
    bytes = redirect(bytes);
    return defineClass(name, bytes, 0, bytes.length);
  }

  private static final String FROM = "java/net/http/HttpClient";
  private static final String TO = "bridge/Client";

  /**
   * HttpClient.newHttpClient() と newBuilder() の呼び出し先を、bridge.Client に変える。
   * 標準の HttpClient には差し替える口がなく、ブラウザで使えないソケットを使うため。
   * クラスファイルの定数表だけを書き換える。処理の中身には触らない。
   */
  static byte[] redirect(byte[] bytes) {
    try {
      DataInputStream in = new DataInputStream(new ByteArrayInputStream(bytes));
      in.skipBytes(8);
      int count = in.readUnsignedShort();
      int[] first = new int[count]; // 1つ目の参照先
      int[] second = new int[count];
      int[] offsets = new int[count]; // メソッドの参照なら、その場所
      String[] texts = new String[count];
      for (int i = 1; i < count; i++) {
        int offset = bytes.length - in.available();
        int tag = in.readUnsignedByte();
        switch (tag) {
          case 1 -> texts[i] = in.readUTF();
          case 3, 4, 9, 17, 18 -> in.skipBytes(4);
          case 5, 6 -> { in.skipBytes(8); i++; }
          case 7, 8, 16, 19, 20 -> first[i] = in.readUnsignedShort();
          case 10, 11, 12 -> {
            first[i] = in.readUnsignedShort();
            second[i] = in.readUnsignedShort();
            if (tag == 10) offsets[i] = offset;
          }
          case 15 -> in.skipBytes(3);
          default -> { return bytes; }
        }
      }
      int end = bytes.length - in.available();
      byte[] patched = bytes.clone();
      boolean isFound = false;
      for (int i = 1; i < count; i++) {
        if (offsets[i] == 0 || !FROM.equals(texts[first[first[i]]])) continue;
        String method = texts[first[second[i]]];
        if (!"newHttpClient".equals(method) && !"newBuilder".equals(method)) continue;
        isFound = true;
        patched[offsets[i] + 1] = (byte) ((count + 1) >> 8);
        patched[offsets[i] + 2] = (byte) (count + 1);
      }
      if (!isFound) return bytes;
      ByteArrayOutputStream result = new ByteArrayOutputStream();
      DataOutputStream out = new DataOutputStream(result);
      out.write(patched, 0, 8);
      out.writeShort(count + 2);
      out.write(patched, 10, end - 10);
      out.writeByte(1);
      out.writeUTF(TO);
      out.writeByte(7);
      out.writeShort(count);
      out.write(patched, end, patched.length - end);
      return result.toByteArray();
    } catch (IOException error) {
      return bytes;
    }
  }
}
