import { createPostgreSQLRuntime, _x } from '../dist/index.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
const { config, options, definitions } = JSON.parse(process.env.XPELL_PG75_ACTOR);
const handle = createPostgreSQLRuntime(config);
let owner;
try {
  const manager = new XEntityManager({ _provider_runtime_context: { _work_folder: '/private/tmp', _postgresql: handle } });
  await _x.loadModuleAsync(manager);
  for (const definition of definitions) {
    const r = await _x.execute({ _module: 'entity-manager', _op: 'register', _params: { _app_id: options._app_id, _env: options._env, _entity: definition } });
    if (!r._ok) throw Error('actor registration failed');
  }
  owner = await manager.acquirePostgreSQLStoreOwner(options);
  process.send({ ok: true, epoch: owner._ownership._epoch });
} catch (e) { process.send({ ok: false, code: e._code ?? 'E_ACTOR' }); }
finally { await owner?.close(); await handle.close(); process.disconnect(); }

