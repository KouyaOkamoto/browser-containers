/** Node.jsに合わせた `code`（ENOENTなど）を持つエラー。Workerとの間は { code, message } で運ぶ。 */
export class ContainerError extends Error {
  /** @param message code を除いた説明。detail でも読める */
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.detail = message;
    this.name = 'ContainerError';
    this.code = code;
  }
}
