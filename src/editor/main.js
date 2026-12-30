import { onEvent } from '../core/events.js';
import { IdbStore } from '../core/store-idb.js';
import { Engine } from '../engine.js';
import { LinkStore } from '../folder/link-store.js';
import { confirmLocalChange } from './confirm.js';
import { ContainerFiles } from './files.js';

const SCHEME = 'container';
const APP = new URL('../../', import.meta.url);
const VSCODE = new URL('node_modules/vscode-web/dist', APP).href;
const params = new URLSearchParams(location.search);

const fail = (message) => {
  document.body.replaceChildren(Object.assign(document.createElement('p'), { className: 'editor-message', textContent: message }));
};

const load = (path) => new Promise((resolve, reject) => {
  document.head.append(Object.assign(document.createElement('script'), {
    src: `${VSCODE}/${path}`, async: false, onload: resolve, onerror: () => reject(new Error(path)),
  }));
});

/** 拡張機能はWorkerで動くので、ファイルの操作をこのページで引き受ける。 */
function serve(files, container) {
  const name = `bc:editor:${crypto.randomUUID()}`;
  const channel = new BroadcastChannel(name);
  const methods = ['stat', 'readDirectory', 'readFile', 'writeFile', 'createDirectory', 'delete', 'rename', 'listFiles', 'search'];
  channel.onmessage = async ({ data: { type, id, method, args } }) => {
    if (type !== 'call' || !methods.includes(method)) return;
    try {
      channel.postMessage({ type: 'result', id, value: await files[method](...args) });
    } catch (error) {
      const message = error.message.replace(`${error.code}: `, '');
      channel.postMessage({ type: 'result', id, error: { code: error.code ?? 'EIO', message } });
    }
  };
  // ターミナルや手元での変更を、開いているエディターにも出す
  onEvent(({ type, container: target, path }) => {
    if (target === container.name && path && type.startsWith('fs.')) {
      channel.postMessage({ type: 'changed', path, removed: type === 'fs.rm' || type === 'fs.whiteout' });
    }
  });
  return name;
}

async function main() {
  const engine = new Engine(await IdbStore.open());
  const container = (await engine.ps()).find((c) => c.id === params.get('container'));
  if (!container) return fail('コンテナがありません。ターミナルで edit コンテナ名 と打って開き直してください。');
  document.title = container.name;
  if (!container.running) return fail(`${container.name} は停止しています。ターミナルで start ${container.name} と打ってから、このページを再読み込みしてください。`);

  const files = new ContainerFiles({
    engine, container, links: await LinkStore.open(), confirm: confirmLocalChange,
  });
  const channel = serve(files, container);

  try {
    document.head.prepend(Object.assign(document.createElement('link'), {
      rel: 'stylesheet', href: `${VSCODE}/out/vs/workbench/workbench.web.main.css`,
    }));
    await load('out/vs/loader.js');
    await load('out/vs/webPackagePaths.js');
    const paths = Object.fromEntries(Object.entries(self.webPackagePaths)
      .map(([name, path]) => [name, `${VSCODE}/node_modules/${name}/${path}`]));
    self.require.config({ baseUrl: `${VSCODE}/out`, recordStats: false, paths });
    await load('out/vs/workbench/workbench.web.main.nls.js');
    await load('out/vs/workbench/workbench.web.main.js');
  } catch {
    return fail('エディターの本体が入っていません。このプロジェクトのフォルダーで npm install を実行してから、再読み込みしてください。');
  }

  self.require(['vs/workbench/workbench.web.main'], ({ create, URI }) => {
    const folderUri = URI.from({ scheme: SCHEME, authority: container.id, path: params.get('folder') ?? '/' });
    create(document.body, {
      productConfiguration: {
        nameShort: 'browser-containers',
        nameLong: 'browser-containers',
        applicationName: 'browser-containers',
        dataFolderName: '.browser-containers',
        version: '1.91.1',
        extensionEnabledApiProposals: { 'browser-containers.container-files': ['fileSearchProvider', 'textSearchProvider'] },
      },
      workspaceProvider: { workspace: { folderUri }, trusted: true, open: async () => false },
      additionalBuiltinExtensions: [URI.parse(new URL('src/editor/extension', APP).href)],
      commands: [{ id: 'browserContainers.connect', handler: () => ({ channel, file: params.get('file') }) }],
      windowIndicator: { label: `$(server) ${container.name}`, tooltip: `コンテナ ${container.name} の中を編集しています` },
      configurationDefaults: {
        'window.title': `\${dirty}\${activeEditorShort}\${separator}${container.name}`,
        'window.autoDetectColorScheme': true,
        'window.commandCenter': false,
        'workbench.layoutControl.enabled': false,
        'workbench.startupEditor': 'none',
        'workbench.tips.enabled': false,
        // 保存するとサーバーが起動し直すので、Ctrl+Sを押したときだけ保存する
        'files.autoSave': 'off',
        // 使っているパッケージの名前が、説明なしに外部へ送られるのを防ぐ
        'typescript.disableAutomaticTypeAcquisition': true,
        'security.workspace.trust.enabled': false,
        'telemetry.telemetryLevel': 'off',
      },
    });
    document.documentElement.dataset.ready = 'true';
  });
}

main().catch((error) => fail(`エディターを開けませんでした: ${error.message}`));
