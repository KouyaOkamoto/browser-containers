import { definitions } from '../../images/index.js';
import { IdbStore } from '../core/store-idb.js';
import { Engine } from '../engine.js';
import { connectServiceWorker } from '../runtime/service-worker-client.js';

/** Service Workerと保存領域につなぎ、付属のイメージを用意する。 */
export async function bootstrap() {
  const clientId = await connectServiceWorker();
  const store = await IdbStore.open();
  const engine = new Engine(store);
  for (const definition of definitions) await engine.build({ ...definition, builtin: true });
  return { clientId, store, engine };
}
