// CGI（RFC 3875）。リクエストを環境変数と標準入力で渡し、標準出力を応答として受け取る。

/** @param path 先頭が / の、エンコードされたままのパス */
export function cgiEnvironment({ method, path, search, headers, length, container, port }) {
  const env = {
    GATEWAY_INTERFACE: 'CGI/1.1',
    SERVER_PROTOCOL: 'HTTP/1.1',
    SERVER_SOFTWARE: 'browser-containers',
    SERVER_NAME: container,
    SERVER_PORT: String(port),
    REMOTE_ADDR: '127.0.0.1',
    REQUEST_METHOD: method,
    REQUEST_URI: path + search,
    SCRIPT_NAME: '',
    PATH_INFO: decode(path),
    QUERY_STRING: search.slice(1),
    HTTP_HOST: `${container}:${port}`,
  };
  if (length) env.CONTENT_LENGTH = String(length);
  for (const [name, value] of headers) {
    if (name === 'content-type') env.CONTENT_TYPE = value;
    // HTTP_PROXY は通信の設定として読まれてしまうので、渡してはいけない
    else if (!['content-length', 'proxy', 'host'].includes(name)) env[`HTTP_${name.toUpperCase().replaceAll('-', '_')}`] = value;
  }
  return env;
}

function decode(path) {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * 標準出力を、応答に直す。
 * @param output Uint8Array
 * @returns {{ status, headers: [名前, 値][], body: Uint8Array }} 先頭にヘッダーがなければ undefined
 */
export function parseCgi(output) {
  const headers = [];
  let status = 200;
  let at = 0;
  for (;;) {
    const end = output.indexOf(10, at);
    if (end < 0) return undefined;
    const line = new TextDecoder().decode(output.subarray(at, end)).replace(/\r$/, '');
    at = end + 1;
    if (!line) break;
    const [, name, value] = /^([\w!#$%&'*+.^`|~-]+):\s*(.*)$/.exec(line) ?? [];
    if (!name) return undefined;
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
    else headers.push([name, value]);
  }
  const isGiven = headers.some(([name]) => name.toLowerCase() === 'location') && status === 200;
  if (!headers.length && status === 200) return undefined;
  if (!(status >= 200 && status <= 599)) return undefined;
  return { status: isGiven ? 302 : status, headers, body: output.subarray(at) };
}
