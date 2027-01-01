package bridge;

import java.net.URL;
import java.net.http.HttpClient;
import java.util.Map;

/** HttpClient の呼び出し先が差し替わり、ほかの処理は元のまま動くことを確かめる。 */
public class RedirectCheck {
  public static class Target implements Runnable {
    @Override public void run() {
      long big = 1L << 40; // 定数表で2つ分の場所を取るもの
      double real = 1.5;
      System.out.println(HttpClient.newHttpClient().getClass().getName() + " "
          + HttpClient.newBuilder().followRedirects(HttpClient.Redirect.ALWAYS).build().followRedirects() + " " + big + " " + real + " 日本");
    }
  }

  public static void main(String[] args) throws Exception {
    String name = "bridge.RedirectCheck$Target";
    byte[] bytes;
    try (var input = RedirectCheck.class.getResourceAsStream("RedirectCheck$Target.class")) { bytes = input.readAllBytes(); }
    ((Runnable) new AppLoader(Map.of(name, bytes), new URL[0]).findClass(name).getConstructor().newInstance()).run();
  }
}
