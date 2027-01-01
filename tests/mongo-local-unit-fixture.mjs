import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after } from 'node:test';
import mongoose from 'mongoose';
import { _x } from '@xpell/core';
import { _xs } from '@xpell/node-core';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
import { MongoConnections } from '../dist/XEntityManager/MongoConnectionManager.js';
import { MongoEntityProvider, initializeMongoAtomicStore } from '../dist/XEntityManager/MongoEntityProvider.js';
import { resolve_entity_scope_identity } from '../dist/XEntityManager/EntityScope.js';

export const replicaURI = 'mongodb://localhost:27171,localhost:27172,localhost:27173/?replicaSet=xnode171';
export const nativeEnabled = process.env.XNODE_MONGO_ATOMIC_TEST === 'yes';
const configs = new Map(), original = _xs.getPath.bind(_xs);
_xs.getPath = (key, fallback) => configs.has(key) ? configs.get(key) : original(key, fallback);
after(async () => { for (const key of configs.keys()) await MongoConnections.disconnect(key.slice('entity_providers.mongo.'.length)); });
let manager;
export const definition = (name, append = false, extra = {}) => ({ _id: name,
  _storage: { _provider: 'mongo', _scope: 'app', ...(append ? { _append_only: true } : {}) },
  _schema: { key: { _type: 'String', _required: true, _index: { _unique: true } },
    amount: { _type: 'Number', _min: 0, _max: Number.MAX_SAFE_INTEGER, _index: true },
    note: { _type: 'String' }, payload: { _type: 'Object' }, ...extra } });
export const unit = (...records) => ({ _unit_id: randomUUID(), _records: records });
export const errorCode = result => result?._result?._code;

export async function openFixture(input = {}) {
  assert.equal(nativeEnabled, true, 'Native fixture requires explicit opt-in');
  const check = await mongoose.createConnection(replicaURI, { dbName: 'xnode171_qualification', serverSelectionTimeoutMS: 5000 }).asPromise();
  assert.equal((await check.db.collection('__fixture').findOne({ _id: 'aime-operations-171' }))._synthetic, true);
  await check.close();
  const token = randomUUID().replaceAll('-', ''), name = input.reopen?.name ?? `mongo171_${token}`;
  const database = input.reopen?.database ?? `xnode171_${token}`;
  assert.match(database, /^xnode171_[a-f0-9]{32}$/);
  const policy = input.reopen?.policy ?? { _store_id: randomUUID(), _replica_set: 'xnode171', _database: database, _timeout_ms: 5000 };
  const scope = input.reopen?.scope ?? { _app_id: `mongo171-${token}`, _env: 'test' };
  const definitions = input.reopen?.definitions ?? (input.definitions ?? [definition('effects'), definition('receipts', true)])
    .map(d => ({ ...d, _storage: { ...d._storage, _mongo: { _connection: name } } }));
  configs.set(`entity_providers.mongo.${name}`, { _uri: input.reopen?.uri ?? replicaURI, _db_name: database, _options: { monitorCommands: true }, _transactions: policy });
  const options = definitions.map(d => ({ _definition: d, _physical_identity: resolve_entity_scope_identity({ ...scope, _entity_id: d._id, _provider: 'mongo', _storage_scope: 'app' }) }));
  if (!input.reopen) await initializeMongoAtomicStore([...options, ...(input.additionalScopes ?? []).flatMap(extraScope => definitions.map(d =>
    ({ _definition: d, _physical_identity: resolve_entity_scope_identity({ ...extraScope, _entity_id: d._id, _provider: 'mongo', _storage_scope: 'app' }) })))]);
  if (!manager) { manager = new XEntityManager(); await _x.loadModuleAsync(manager); }
  const command = (op, params = {}) => _x.execute({ _module: 'entity-manager', _op: op, _params: { ...scope, ...params } });
  for (const d of definitions) {
    const response = await command('register', { _entity: d });
    assert.equal(response._ok, true, JSON.stringify(response));
  }
  const control = { now: 1000, fault: undefined, hook: undefined };
  const binding = { ...scope, _entities: definitions.map(d => ({ _entity: d._id, _write: true })), _durability_contract: 'provider-neutral-v1',
    _clock: () => control.now, _fault: point => { control.hook?.(point); if (point === control.fault) throw Error('synthetic fault'); }, ...input.binding };
  const bound = await manager.bindLocalUnit(binding);
  const connection = MongoConnections.getConnection(name), native = connection.db;
  const providers = new Map([...manager._entities.values()].filter(e => e._app_id === scope._app_id).map(e => [e._definition._id, e._provider]));
  const collection = entity => native.collection(providers.get(entity)._physical_entity_name);
  const read = async (entity, id) => {
    const r = await command('get', { _entity: entity, _id: id }); assert.equal(r._ok, true, JSON.stringify(r)); return r._result._record;
  };
  const create = (entity, id = randomUUID(), fields = {}) => ({ _entity: entity, _id: id, _expect: null, _create: { _id: id, key: id, amount: 1, ...fields } });
  const descriptor = { name, database, policy, scope, definitions };
  const close = async (drop = true) => {
    for (const d of definitions) await command('unregister', { _entity: d._id });
    if (drop) await native.dropDatabase();
    await MongoConnections.disconnect(name); configs.delete(`entity_providers.mongo.${name}`);
  };
  return { manager, scope, command, control, options: binding, bound, connection, native, providers, collection, read, create, close, descriptor,
    count: entity => collection(entity).countDocuments() };
}
export async function unitFixture(t, input) { const f = await openFixture(input); t.after(() => f.close()); return f; }
export { MongoEntityProvider, MongoConnections, configs };
