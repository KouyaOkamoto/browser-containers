package bridge;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.*;

/** java.net.http.HttpClient の代わり。通信は JavaScriptの fetch で行う。 */
public class Client extends HttpClient {
  private final Settings settings;

  private Client(Settings settings) { this.settings = settings; }

  public static HttpClient newHttpClient() { return new Settings().build(); }
  public static HttpClient.Builder newBuilder() { return new Settings(); }

  private static class Settings implements HttpClient.Builder {
    CookieHandler cookies; Duration timeout; SSLContext context; SSLParameters parameters; Executor executor;
    Redirect redirect = Redirect.NEVER; Version version = Version.HTTP_1_1; ProxySelector proxy; Authenticator authenticator;
    @Override public Builder cookieHandler(CookieHandler value) { cookies = value; return this; }
    @Override public Builder connectTimeout(Duration value) { timeout = value; return this; }
    @Override public Builder sslContext(SSLContext value) { context = value; return this; }
    @Override public Builder sslParameters(SSLParameters value) { parameters = value; return this; }
    @Override public Builder executor(Executor value) { executor = value; return this; }
    @Override public Builder followRedirects(Redirect value) { redirect = value; return this; }
    @Override public Builder version(Version value) { version = value; return this; }
    @Override public Builder priority(int value) { return this; }
    @Override public Builder proxy(ProxySelector value) { proxy = value; return this; }
    @Override public Builder authenticator(Authenticator value) { authenticator = value; return this; }
    @Override public HttpClient build() { return new Client(this); }
  }

  @Override public Optional<CookieHandler> cookieHandler() { return Optional.ofNullable(settings.cookies); }
  @Override public Optional<Duration> connectTimeout() { return Optional.ofNullable(settings.timeout); }
  @Override public Redirect followRedirects() { return settings.redirect; }
  @Override public Optional<ProxySelector> proxy() { return Optional.ofNullable(settings.proxy); }
  @Override public SSLContext sslContext() { return settings.context; }
  @Override public SSLParameters sslParameters() { return settings.parameters; }
  @Override public Optional<Authenticator> authenticator() { return Optional.ofNullable(settings.authenticator); }
  @Override public Version version() { return settings.version; }
  @Override public Optional<Executor> executor() { return Optional.ofNullable(settings.executor); }

  @Override public <T> HttpResponse<T> send(HttpRequest request, HttpResponse.BodyHandler<T> handler) throws IOException {
    byte[] body = request.bodyPublisher().map(Client::read).orElse(new byte[0]);
    Web.Reply reply = Web.fetch(request.uri().toString(), request.method(), request.headers().map(), body);
    HttpHeaders headers = HttpHeaders.of(reply.headers(), (name, value) -> true);
    HttpResponse.BodySubscriber<T> subscriber = handler.apply(new HttpResponse.ResponseInfo() {
      @Override public int statusCode() { return reply.status(); }
      @Override public HttpHeaders headers() { return headers; }
      @Override public Version version() { return Version.HTTP_1_1; }
    });
    subscriber.onSubscribe(new Flow.Subscription() {
      @Override public void request(long count) {}
      @Override public void cancel() {}
    });
    if (reply.body().length > 0) subscriber.onNext(List.of(ByteBuffer.wrap(reply.body())));
    subscriber.onComplete();
    T value = subscriber.getBody().toCompletableFuture().join();
    return new Response<>(request, reply.status(), headers, value);
  }

  @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(HttpRequest request, HttpResponse.BodyHandler<T> handler) {
    CompletableFuture<HttpResponse<T>> future = new CompletableFuture<>();
    Runnable action = () -> {
      try { future.complete(send(request, handler)); } catch (Throwable error) { future.completeExceptionally(error); }
    };
    if (settings.executor != null) settings.executor.execute(action);
    else {
      Thread thread = new Thread(action, "HttpClient");
      thread.setDaemon(true);
      thread.start();
    }
    return future;
  }

  @Override public <T> CompletableFuture<HttpResponse<T>> sendAsync(
      HttpRequest request, HttpResponse.BodyHandler<T> handler, HttpResponse.PushPromiseHandler<T> ignored) {
    return sendAsync(request, handler);
  }

  private static byte[] read(HttpRequest.BodyPublisher publisher) {
    ByteArrayOutputStream output = new ByteArrayOutputStream();
    CompletableFuture<byte[]> result = new CompletableFuture<>();
    publisher.subscribe(new Flow.Subscriber<ByteBuffer>() {
      @Override public void onSubscribe(Flow.Subscription subscription) { subscription.request(Long.MAX_VALUE); }
      @Override public void onNext(ByteBuffer buffer) {
        byte[] bytes = new byte[buffer.remaining()];
        buffer.get(bytes);
        output.write(bytes, 0, bytes.length);
      }
      @Override public void onError(Throwable error) { result.completeExceptionally(error); }
      @Override public void onComplete() { result.complete(output.toByteArray()); }
    });
    return result.join();
  }

  private record Response<T>(HttpRequest request, int statusCode, HttpHeaders headers, T body) implements HttpResponse<T> {
    @Override public Optional<HttpResponse<T>> previousResponse() { return Optional.empty(); }
    @Override public Optional<SSLSession> sslSession() { return Optional.empty(); }
    @Override public URI uri() { return request.uri(); }
    @Override public Version version() { return Version.HTTP_1_1; }
  }
}
