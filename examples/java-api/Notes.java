import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;

/** ファイルに保存するメモ。 */
public class Notes {
  private final Path file;

  public Notes(Path file) throws IOException {
    this.file = file;
    Files.createDirectories(file.getParent());
  }

  public synchronized List<String> list() throws IOException {
    return Files.exists(file) ? Files.readAllLines(file) : List.of();
  }

  public synchronized void add(String text) throws IOException {
    String line = text.replaceAll("\\R", " ") + "\n";
    Files.writeString(file, line, StandardOpenOption.CREATE, StandardOpenOption.APPEND);
  }
}
