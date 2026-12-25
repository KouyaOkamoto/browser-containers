/** Node.jsに合わせた `code`（ENOENTなど）を持つエラー。Workerとの間は { code, message } で運ぶ。 */
export class ContainerError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'ContainerError';
    this.code = code;
  }
}
