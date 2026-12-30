import { ContainerError } from '../core/errors.js';

const BASE = 'https://cdn.jsdelivr.net/npm';

/** jsDelivr。npmのパッケージを、ブラウザで動くESモジュールに変換して配っている。 */
export class Cdn {
  #fetch;

  constructor(fetch = (...args) => globalThis.fetch(...args)) { this.#fetch = fetch; }

  async #get(path, label) {
    let response;
    try {
      response = await this.#fetch(`${BASE}/${path}`);
    } catch {
      throw new ContainerError('ENETWORK', 'パッケージの配布元（cdn.jsdelivr.net）に接続できません');
    }
    if (response.status === 404) throw new ContainerError('E404', `パッケージが見つかりません: ${label}`);
    if (!response.ok) throw new ContainerError('ENETWORK', `${label} を取得できません（HTTP ${response.status}）`);
    return response.text();
  }

  /** '^4' のような範囲やタグを、実際のバージョンに決める。 */
  async version(name, range) {
    const label = `${name}@${range}`;
    if (/[:/]/.test(range)) throw new ContainerError('EINVAL', `このバージョンの書き方には対応していません: ${label}`);
    return JSON.parse(await this.#get(`${name}@${encodeURIComponent(range)}/package.json`, label)).version;
  }

  async module({ name, version, subpath }) {
    const label = `${name}@${version}${subpath && `/${subpath}`}`;
    const source = await this.#get(`${name}@${version}/${subpath && `${subpath}/`}+esm`, label);
    // 変換に失敗しても200で返り、先頭のコメントに理由が書かれている
    const failure = /^\/\*\*\s*\*\s*Failed to bundle[^:]*:\s*(.+)/.exec(source)?.[1];
    if (failure) {
      const builtin = /Node\.js built-in module "([^"]+)"/.exec(failure)?.[1];
      throw new ContainerError('EUNSUPPORTED', builtin
        ? `${label} は、Node.jsの機能（${builtin}）を使うため動きません`
        : `${label} は、ブラウザ向けに変換できません: ${failure}`);
    }
    return source.replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n');
  }
}

/** '/npm/react@19.0.0/jsx-runtime/+esm' を分解する。 */
export function parseCdnPath(path) {
  const match = /^\/npm\/((?:@[^/@]+\/)?[^/@]+)@([^/]+)(?:\/(.+))?\/\+esm$/.exec(path);
  return match && { name: match[1], version: match[2], subpath: match[3] ?? '' };
}
