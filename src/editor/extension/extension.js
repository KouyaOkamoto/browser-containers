// VS Codeの拡張機能。コンテナのファイルを読み書きできるようにする。
// 拡張機能はWorkerで動き、確認の画面などを出せないので、操作はすべてページ（src/editor/main.js）に頼む。
const vscode = require('vscode');

const { FileType, FileChangeType, FileSystemError } = vscode;
const ERRORS = {
  ENOENT: FileSystemError.FileNotFound,
  EEXIST: FileSystemError.FileExists,
  EISDIR: FileSystemError.FileIsADirectory,
  ENOTDIR: FileSystemError.FileNotADirectory,
};
const typeOf = (type) => (type === 'dir' ? FileType.Directory : FileType.File);

/** 確認で「いいえ」を選んだだけなので、「保存に失敗しました」の通知を出したままにしない。 */
function hideToasts() {
  for (const delay of [50, 150, 400]) setTimeout(() => vscode.commands.executeCommand('notifications.clearAll'), delay);
}

function connect() {
  const pending = new Map();
  let nextId = 0;
  let onChange = () => {};
  const channel = vscode.commands.executeCommand('browserContainers.connect').then(({ channel: name }) => {
    const opened = new BroadcastChannel(name);
    opened.onmessage = ({ data }) => {
      if (data.type === 'changed') return onChange(data);
      if (data.type !== 'result') return;
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error?.code === 'ECANCELED') hideToasts();
      if (data.error) reject((ERRORS[data.error.code] ?? FileSystemError.Unavailable)(data.error.message));
      else resolve(data.value);
    };
    return opened;
  });
  return {
    set onChange(listener) { onChange = listener; },
    async call(method, ...args) {
      const opened = await channel;
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        opened.postMessage({ type: 'call', id, method, args });
      });
    },
  };
}

exports.activate = async (context) => {
  const page = connect();
  const changes = new vscode.EventEmitter();
  const known = new Set(); // 一覧に出したことのあるパス。新しいファイルかどうかを見分ける
  const root = vscode.workspace.workspaceFolders[0].uri;
  let queue = [];

  /** パッケージの型定義を用意する。TypeScriptが先に探し終えていたら、もう一度探させる。 */
  async function loadTypes() {
    try {
      const { needsRestart, isComplete } = await page.call('loadTypes');
      if (needsRestart) await vscode.commands.executeCommand('typescript.restartTsServer');
      if (!isComplete) vscode.window.setStatusBarMessage('$(warning) 一部のパッケージの型を取得できませんでした', 10_000);
    } catch (error) {
      vscode.window.setStatusBarMessage(`$(warning) パッケージの型を取得できませんでした（${error.message}）`, 10_000);
    }
  }
  const updateTypes = () => vscode.window.setStatusBarMessage('$(sync~spin) パッケージの型を準備しています', loadTypes());

  page.onChange = ({ path, removed }) => {
    if (path.endsWith('/node_modules/.imports.json')) updateTypes();
    if (!queue.length) {
      setTimeout(() => {
        changes.fire(queue);
        queue = [];
      }, 50);
    }
    const isNew = !known.has(path);
    if (removed) known.delete(path);
    else known.add(path);
    const type = removed ? FileChangeType.Deleted : isNew ? FileChangeType.Created : FileChangeType.Changed;
    queue.push({ type, uri: root.with({ path }) });
  };

  context.subscriptions.push(vscode.workspace.registerFileSystemProvider('container', {
    onDidChangeFile: changes.event,
    watch: () => ({ dispose() {} }), // 変更は常に知らせている
    async stat({ path }) {
      const { type, size, mtime, readonly } = await page.call('stat', path);
      known.add(path);
      return { type: typeOf(type), size, mtime, ctime: 0, permissions: readonly ? vscode.FilePermission.Readonly : undefined };
    },
    async readDirectory({ path }) {
      const entries = await page.call('readDirectory', path);
      for (const [name] of entries) known.add(`${path === '/' ? '' : path}/${name}`);
      return entries.map(([name, type]) => [name, typeOf(type)]);
    },
    readFile: ({ path }) => page.call('readFile', path),
    writeFile: ({ path }, content, options) => page.call('writeFile', path, content, options),
    createDirectory: ({ path }) => page.call('createDirectory', path),
    delete: ({ path }) => page.call('delete', path),
    rename: (from, to, options) => page.call('rename', from.path, to.path, options),
  }, { isCaseSensitive: true }));

  // Ctrl+P と全文検索。VS Codeは、独自のファイルの探し方を知らない
  context.subscriptions.push(vscode.workspace.registerFileSearchProvider('container', {
    async provideFileSearchResults(query, { folder }) {
      return (await page.call('listFiles', folder.path)).map((path) => folder.with({ path }));
    },
  }));
  context.subscriptions.push(vscode.workspace.registerTextSearchProvider('container', {
    async provideTextSearchResults(query, { folder, maxResults }, progress, token) {
      for (const { path, lines } of await page.call('search', folder.path, query, maxResults)) {
        if (token.isCancellationRequested) return {};
        for (const { line, text, matches } of lines) {
          progress.report({
            uri: folder.with({ path }),
            ranges: matches.map(([start, end]) => new vscode.Range(line, start, line, end)),
            preview: { text, matches: matches.map(([start, end]) => new vscode.Range(0, start, 0, end)) },
          });
        }
      }
      return {};
    },
  }));

  updateTypes();
  const { file } = await vscode.commands.executeCommand('browserContainers.connect');
  // ここで待つと、前回のタブの復元（拡張機能の準備が終わるのを待っている）と互いに待ち合って止まる
  if (file) vscode.window.showTextDocument(root.with({ path: file }), { preview: false });
};
