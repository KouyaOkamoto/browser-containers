import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;

/** メモを1行ずつファイルに保存するAPI。GET /notes で一覧、POST /notes で追加。 */
public class Main {
  public static void main(String[] args) throws IOException {
    var notes = new Notes(Path.of("data", "notes.txt"));
    var server = HttpServer.create(new InetSocketAddress(8080), 0);

    server.createContext("/", exchange -> send(exchange, 200, "メモのAPIです。/notes を見てください\n"));
    server.createContext("/notes", exchange -> {
      switch (exchange.getRequestMethod()) {
        case "GET" -> send(exchange, 200, String.join("\n", notes.list()) + "\n");
        case "POST" -> {
          String text = new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8);
          notes.add(text);
          send(exchange, 201, "追加しました: " + text + "\n");
        }
        default -> send(exchange, 405, "GET か POST を使ってください\n");
      }
    });

    server.start();
    System.out.println("8080番で待ち受けています");
  }

  static void send(HttpExchange exchange, int status, String text) throws IOException {
    byte[] body = text.getBytes(StandardCharsets.UTF_8);
    exchange.getResponseHeaders().set("Content-Type", "text/plain; charset=utf-8");
    exchange.sendResponseHeaders(status, body.length);
    try (var output = exchange.getResponseBody()) {
      output.write(body);
    }
  }
}
