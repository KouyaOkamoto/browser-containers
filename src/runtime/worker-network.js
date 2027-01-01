const ROOT = new URL('../../', import.meta.url);

/** コンテナの画面やサーバーの、本当のURL。 */
export const serverUrl = (name, port, path) => new URL(`@${name}/${port}${path}`, ROOT);

/** 'http://api:3000/users' のような、Dockerと同じ書き方なら、コンテナへのURLに直す。 */
function resolveUrl(href, self) {
  const url = new URL(href, location.href);
  const isContainer = url.protocol === 'http:' && url.origin !== location.origin && /^[a-z0-9][a-z0-9_-]*$/.test(url.hostname);
  if (!isContainer) return undefined;
  return serverUrl(url.hostname === 'localhost' ? self : url.hostname, url.port || 80, url.pathname + url.search);
}

/** Workerの中の fetch と XMLHttpRequest で、コンテナの名前を使えるようにする。 @param self このコンテナの名前 */
export function connectNetwork(self) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const target = resolveUrl(input instanceof Request ? input.url : input, self);
    if (!target) return originalFetch(input, options);
    return originalFetch(input instanceof Request ? new Request(target, input) : target, options);
  };
  const { open } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function openContainer(method, url, ...rest) {
    return open.call(this, method, resolveUrl(url, self) ?? url, ...rest);
  };
}
