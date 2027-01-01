import assert from 'node:assert/strict';
import { _x } from '../dist/index.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
import { fixture } from './postgresql-fixture.mjs';
import { unitDefinition } from './postgresql-local-unit-fixture.mjs';
import { migrateTrackedStore, migratePostgreSQLStore, provisionPostgreSQLOwnerRole } from '../dist/XEntityManager/PostgreSQLSchema.js';

let manager;
export async function ownerFixture(t, input = {}) {
  const definitions = input.definitions ?? ['effects','receipts','keys','reference'].map(name => unitDefinition(name, name === 'receipts'));
  const f = await fixture(t, definitions, { connection: input.connection, nativeOwnerRole: true, nativeBackupRole: input.backup === true, nativeVerificationRole:input.version>=4 });
  await migratePostgreSQLStore({ ...f.maintenance, _from_version: 1, _to_version: 2 });
  await migratePostgreSQLStore({ ...f.maintenance, _connection: { ...f.maintenance._connection, _expected_schema_version: 2 }, _from_version: 2, _to_version: 3 });
  let maintenance = { ...f.maintenance, _connection: { ...f.maintenance._connection, _expected_schema_version: 3 } };
  if(input.version===4||input.version===5) {
    await migratePostgreSQLStore({...maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_authorize_recovery_migration:true});
    maintenance={...maintenance,_connection:{...maintenance._connection,_expected_schema_version:4}};
  }
  await provisionPostgreSQLOwnerRole({ ...maintenance, _owner_role: f.leaseRole, _authorize_owner_role: true });
  if(input.version===5) {
    await migrateTrackedStore({...maintenance,_tracking:input.tracking,_owner_role:f.leaseRole,_authorize_tracking:true});
    maintenance={...maintenance,_connection:{...maintenance._connection,_expected_schema_version:5}};
  }
  const config = structuredClone(f.runtimeOptions); config._connections.primary._expected_schema_version = input.version??3;
  const handle = f.runtime(config), context = { ...f.context, _postgresql: handle };
  if (!manager) { manager = new XEntityManager({ _provider_runtime_context: context }); await _x.loadModuleAsync(manager); }
  else manager._provider_runtime_context = context;
  const scope = { _app_id: 'pg73', _env: 'test' };
  const command = (op, params = {}) => _x.execute({ _module: 'entity-manager', _op: op, _params: { ...scope, ...params } });
  for (const d of definitions) assert.equal((await command('register', { _entity: d }))._ok, true);
  t.after(async () => { for (const d of definitions) await command('unregister', { _entity: d._id }); });
  const options = { ...scope, _connection: 'primary', _owner_connection_string_env: f.leaseEnv,
    _entities: definitions.map(d => ({ _entity: d._id, _unit_write: !['keys','reference'].includes(d._id), _ordinary_write: d._id === 'keys' })) };
  const owner = input.acquire === false ? undefined : await manager.acquirePostgreSQLStoreOwner(options);
  const bind = (extra = {}) => manager.bindLocalUnit({ ...scope, _entities: [{ _entity: 'effects', _write: true }, { _entity: 'receipts', _write: true }],
    _durability_contract: 'provider-neutral-v1', _owner_context: owner?._context, ...extra });
  return { ...f, config, context, handle, manager, scope, command, options, owner, bind, maintenance };
}
