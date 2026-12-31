import { ContainerError } from '../core/errors.js';
import { pickName } from '../core/names.js';
import { LinkStore } from '../folder/link-store.js';
import { DOCKERFILE } from '../dockerfile/build.js';
import { readProject } from '../folder/project.js';
import { scanFolder } from '../folder/scan.js';
import { COMPOSE_FILES, parseCompose, readName } from './config.js';

const READ = { mode: 'read' };

/** compose.yaml の中身。なければ undefined。 */
async function readComposeFile(handle) {
  for (const name of COMPOSE_FILES) {
    try {
      return { name, text: await (await (await handle.getFileHandle(name)).getFile()).text() };
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
    }
  }
  return undefined;
}

export const isComposeProject = async (handle) => await readComposeFile(handle) !== undefined;

const mountPath = (volume) => volume.split(':')[1];

/**
 * compose.yaml に書かれた複数のコンテナを、まとめて動かす。
 * プロジェクトとフォルダーの対応は、down しても残す（次の up で選び直さずに済む）。
 */
export class Compose {
  #engine;
  #start;
  #folders;
  #notify;
  #projects;

  static async create({ engine, start, folders, notify }) {
    const compose = new Compose();
    compose.#engine = engine;
    compose.#start = start;
    compose.#folders = folders;
    compose.#notify = notify;
    compose.#projects = await LinkStore.open('projects');
    return compose;
  }

  /** [{ name, containers }] */
  async list() {
    const containers = await this.#engine.ps();
    return (await this.#projects.list()).map(({ id }) => ({
      name: id, containers: containers.filter((c) => c.compose?.project === id),
    }));
  }

  /**
   * 名前を省いたときは、1つしかなければそれを選ぶ。
   * @param isActive コンテナがあるものを優先する。down したまま覚えているものに邪魔されないようにする
   */
  async find(name, { isActive = false } = {}) {
    const projects = await this.list();
    if (name !== undefined) {
      const found = projects.find((project) => project.name === name);
      if (found) return found;
      throw new ContainerError('ENOPROJECT', `プロジェクトがありません: ${name}（compose ls で一覧を見られます）`);
    }
    const active = projects.filter((project) => project.containers.length);
    if (isActive && active.length === 1) return active[0];
    if (projects.length === 1) return projects[0];
    throw new ContainerError('ENOPROJECT', projects.length
      ? `プロジェクトが複数あります。compose -p 名前 の形で選んでください: ${projects.map((p) => p.name).join('、')}`
      : 'プロジェクトがありません。compose.yaml のあるフォルダーを open で開いてください');
  }

  /** compose ls から外す。 */
  async forget({ name, containers }) {
    if (containers.length) throw new ContainerError('EBUSY', `コンテナが残っています。先に compose -p ${name} down と打ってください`);
    await this.#projects.delete(name);
  }

  async isEmpty() { return !(await this.#projects.list()).length; }

  /** 選ばれたフォルダーを動かす。前にも開いたフォルダーなら、同じプロジェクトとして扱う。 */
  async open(handle) {
    const projects = await this.#projects.list();
    for (const project of projects) if (await project.handle.isSameEntry(handle)) return this.up(project.id);
    const { name: file, text } = await readComposeFile(handle);
    let name;
    try {
      name = await readName(text);
    } catch (error) {
      throw new ContainerError('ECOMPOSE', `${file}: ${error.detail ?? error.message}`);
    }
    const id = pickName(name ?? handle.name, projects.map((project) => project.id));
    return this.#up(id, handle, () => this.#projects.put({ id, handle }));
  }

  async up(id) {
    const { handle } = await this.#projects.get(id);
    if (await handle.requestPermission(READ) !== 'granted') {
      throw new ContainerError('EACCES', 'フォルダーを読む許可がありません');
    }
    return this.#up(id, handle);
  }

  /** @param onReady 設定に問題がないと分かり、コンテナを作り始める前に呼ぶ */
  async #up(project, handle, onReady) {
    const { services, ownVolumes, ignored } = await this.#plan(project, handle);
    await onReady?.();
    for (const volume of ownVolumes) await this.#engine.createVolume(volume, { project });

    const results = [];
    for (const { container, spec, ...service } of services) {
      const done = await this.#apply(project, service, spec, container);
      results.push(`${service.name}　${done}`);
    }
    if (results.some((result) => !result.endsWith('そのまま')) && services.some(({ spec }) => spec.isBuilt)) {
      this.#notify('Dockerfile から作ったコンテナは、保存しても自動では変わりません。compose up と打つと作り直します');
    }
    const names = new Set(services.map(({ name }) => name));
    const orphans = (await this.#containers(project)).filter((c) => !names.has(c.name));
    if (orphans.length) {
      this.#notify(`設定から消えたコンテナが残っています: ${orphans.map((c) => c.name).join('、')}（rm -f で消せます）`);
    }
    if (ignored.length) this.#notify(`読み飛ばした項目: ${ignored.join('、')}（なくても動きます。ポートはすべて開いています）`);
    return results.join('\n');
  }

  async #containers(project) {
    return (await this.#engine.ps()).filter((c) => c.compose?.project === project);
  }

  /** 何かを変える前に、すべてのサービスの設定を確かめる。 */
  async #plan(project, handle) {
    const file = await readComposeFile(handle);
    if (!file) {
      throw new ContainerError('ECOMPOSE',
        `${handle.name} に compose.yaml がありません。フォルダーを移動したときは、open で選び直してください`);
    }
    try {
      const { services, ...others } = await parseCompose(file.text, project);
      const [containers, images] = await Promise.all([this.#engine.ps(), this.#engine.images()]);
      const planned = [];
      for (const service of services) {
        const name = `${project}-${service.service}`;
        const container = containers.find((c) => c.name === name);
        if (container && container.compose?.project !== project) {
          throw new ContainerError('EEXIST', `${name} という名前のコンテナが、すでに別にあります`);
        }
        const spec = await this.#resolve(name, service, handle, images).catch((error) => {
          throw new ContainerError('ECOMPOSE', `${service.service}: ${error.detail ?? error.message}`);
        });
        planned.push({ name, service: service.service, container, spec });
      }
      return { services: planned, ...others };
    } catch (error) {
      if (error.code !== 'ECOMPOSE') throw error;
      throw new ContainerError('ECOMPOSE', `${file.name}: ${error.detail}`);
    }
  }

  /** 1つのサービスを、コンテナを作れる形にする。hash が同じなら作り直さなくてよい。 */
  async #resolve(name, { build, image, env, volumes }, root, images) {
    if (image !== undefined) {
      const found = images.find((i) => i.ref === image);
      if (!found) {
        throw new ContainerError('ENOIMAGE',
          `イメージがありません: ${image}（Docker Hubのイメージは使えません。images で一覧を見られます）`);
      }
      return { image, env, volumes, hash: JSON.stringify([found.id, env, volumes]) };
    }
    let handle = root;
    try {
      for (const part of build) handle = await handle.getDirectoryHandle(part);
    } catch (error) {
      if (!['NotFoundError', 'TypeMismatchError'].includes(error.name)) throw error;
      throw new ContainerError('ENOENT', `フォルダーがありません: ${build.join('/')}`);
    }
    const files = await scanFolder(handle);
    if (files.has(DOCKERFILE)) {
      const steps = [];
      let isChanged = false;
      const built = await this.#engine.buildDockerfile({
        ref: name, files, onStep: (text, { isCached }) => { steps.push(text); isChanged ||= !isCached; },
      });
      if (isChanged) this.#notify(`${name} のイメージを作りました\n${steps.join('\n')}`);
      return { image: name, env, volumes, hash: JSON.stringify([built.id, env, volumes]), isBuilt: true };
    }
    const own = await readProject(files);
    const places = new Set(volumes.map(mountPath));
    // container.json の設定に、compose.yaml の設定を重ねる
    const config = {
      from: own.from,
      servers: own.servers,
      env: { ...own.env, ...env },
      volumes: [...(own.volumes ?? []).filter((volume) => !places.has(mountPath(volume))), ...volumes],
    };
    return { handle, files, config, hash: JSON.stringify([build, config]) };
  }

  async #apply(project, { name, service }, spec, container) {
    if (container?.compose.hash === spec.hash) {
      const { running } = container;
      if (spec.handle) await this.#folders.reopen(container);
      else if (!running) await this.#start(container.id);
      return running ? 'そのまま' : '起動しました';
    }
    if (container) {
      await this.#engine.stop(container.id);
      await this.#engine.rm(container.id);
    }
    const compose = { project, service, hash: spec.hash };
    if (spec.handle) {
      await this.#folders.add({ name, compose, ...spec });
    } else {
      const { id } = await this.#engine.create({ name, compose, image: spec.image, env: spec.env, volumes: spec.volumes });
      await this.#start(id);
    }
    return container ? '設定が変わったので作り直しました' : '作成しました';
  }

  /** @param withVolumes このプロジェクトのために作ったボリュームも消すか */
  async down({ name, containers }, { withVolumes = false } = {}) {
    const removed = [];
    for (const { id, name: container } of containers.toReversed()) {
      await this.#engine.stop(id);
      await this.#engine.rm(id);
      removed.push(container);
    }
    if (withVolumes) {
      for (const volume of await this.#engine.volumes()) {
        if (volume.project !== name) continue;
        await this.#engine.removeVolume(volume.name);
        removed.push(`ボリューム ${volume.name}`);
      }
    }
    return removed;
  }
}
