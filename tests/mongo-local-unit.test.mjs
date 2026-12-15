import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { _x } from '@xpell/core';
import { _xem } from '@xpell/node-core';
import { nativeEnabled, unitFixture, unit, definition, errorCode, MongoEntityProvider, configs } from './mongo-local-unit-fixture.mjs';
const native = (name, fn) => test(name, { skip: !nativeEnabled }, fn);

native('native session commits two entities with exact majority-journaled unfenced receipt and one COMMIT', async t => {
  const f = await unitFixture(t), commands = [];
  f.connection.getClient().on('commandStarted', e => commands.push(e));
  const u = unit(f.create('effects'), f.create('receipts'));
  const r = await f.bound.commit(u); assert.equal(r._ok, true, JSON.stringify(r));
  assert.deepEqual(r._result._durability_attestation, { ...f.bound._durability_contract, _unit_id: u._unit_id, _commit: 'confirmed' });
  assert.deepEqual(r._result._durability, { _backend: 'mongo', _profile: 'mongo-majority-journaled-v1' });
  assert.equal(r._result._durability_attestation._ownership._mode, 'unfenced');
  const commit = commands.filter(e => e.commandName === 'commitTransaction'); assert.equal(commit.length, 1);
  assert.deepEqual(commit[0].command.writeConcern, { w: 'majority', j: true, wtimeout: 5000 });
  assert.equal(commit[0].command.maxTimeMS, 5000);
  const transactional = commands.filter(e => e.command.autocommit === false);
  assert.equal(transactional[0].commandName, 'update'); assert.equal(transactional[0].command.startTransaction, true);
  assert.equal(transactional[0].command.readConcern.level, 'snapshot');
  assert.equal(new Set(transactional.map(e => JSON.stringify(e.command.lsid))).size, 1);
  assert.equal((await f.read('effects', u._records[0]._id))._created_at, '1970-01-01T00:00:01.000Z');
  assert.equal(f.providers.get('effects').getCapability('runtime-entity-handle')._supported, false);
  assert.throws(() => f.providers.get('effects').getRuntimeEntityHandle());
});

for (const point of ['after_prepare', 'after_guards', 'after_write_1', 'after_write_2', 'before_commit']) native(`native whole-unit rollback at ${point}`, async t => {
  const f = await unitFixture(t), u = unit(f.create('effects'), f.create('receipts')); let hit = false;
  f.control.fault = point; f.control.hook = p => { if (p === point) hit = true; };
  assert.equal((await f.bound.commit(u))._ok, false); assert.equal(hit, true);
  for (const op of u._records) assert.equal(await f.read(op._entity, op._id), null);
});

native('exact present/null/absent guards and stale snapshots reject without effects', async t => {
  const f = await unitFixture(t), a = f.create('effects', undefined, { note: null, payload: { x: [1, null] } });
  assert.equal((await f.bound.commit(unit(a)))._ok, true); const row = await f.read('effects', a._id), missing = { ...row }; delete missing.note;
  for (const expect of [null, missing, { ...row, amount: 2 }]) {
    const b = f.create('receipts'), r = await f.bound.commit(unit({ _entity: 'effects', _id: a._id, _expect: expect }, b));
    assert.equal(errorCode(r), 'E_ENTITY_LOCAL_UNIT_CONFLICT'); assert.equal(await f.read('receipts', b._id), null);
  }
  assert.equal((await f.bound.commit(unit({ _entity: 'effects', _id: a._id, _expect: row, _update: { amount: 2 } })))._ok, true);
});

native('late unique failure aborts earlier writes; ordinary multi-update is atomic too', async t => {
  const f = await unitFixture(t), old = f.create('receipts', undefined, { key: 'duplicate' });
  assert.equal((await f.bound.commit(unit(old)))._ok, true);
  const a = f.create('effects'), b = f.create('receipts', undefined, { key: 'duplicate' });
  assert.equal(errorCode(await f.bound.commit(unit(a, b))), 'E_ENTITY_LOCAL_UNIT_CONSTRAINT'); assert.equal(await f.read('effects', a._id), null);
  const p = f.providers.get('effects'); await p.add({ key: 'a', amount: 1 }); await p.add({ key: 'b', amount: 1 });
  const before = (await p.find())._data;
  await assert.rejects(p.update({ amount: 1 }, { key: 'same' })); assert.deepEqual((await p.find())._data, before);
  assert.equal((await p.delete({ amount: 1 }))._deleted, 2);
});

native('authority, neutral contract negotiation, limits and append-only rules remain closed', async t => {
  const f = await unitFixture(t), a = f.create('effects');
  for (const extra of [{ _durability_contract: undefined }, { _owner_context: {} }]) await assert.rejects(f.manager.bindLocalUnit({ ...f.options, ...extra }));
  const reader = await f.manager.bindLocalUnit({ ...f.options, _entities: [{ _entity: 'effects', _write: false }] });
  assert.equal((await reader.commit(unit(a)))._ok, false);
  const key = [...f.manager._local_units.keys()].at(-1);
  assert.equal((await _x.execute({ _module: 'entity-manager', _op: 'commit-local-unit', _ctx: {}, _params: { _local_unit_key: key, _unit: unit(a) } }))._ok, false);
  assert.equal((await f.bound.commit(unit(...Array.from({ length: 5 }, () => f.create('effects')))))._ok, false);
  const expanded = await f.manager.bindLocalUnit({ ...f.options, _capacity_profile: 'expanded-v1' });
  const r = await expanded.commit(unit(...Array.from({ length: 5 }, () => f.create('effects'))));
  assert.equal(r._ok, true, JSON.stringify(r)); assert.deepEqual(r._result._capacity, expanded._capacity);
  const receipt = f.create('receipts'); assert.equal((await f.bound.commit(unit(receipt)))._ok, true);
  const row = await f.read('receipts', receipt._id);
  assert.equal((await f.bound.commit(unit({ _entity: 'receipts', _id: row._id, _expect: row, _update: { amount: 2 } })))._ok, false);
  await assert.rejects(f.providers.get('receipts').delete({ _id: row._id }));
  await assert.rejects(f.providers.get('receipts').update({ _id: row._id }, { amount: 2 }));
});

for (let n = 1; n <= 5; n++) native(`expanded five-write transaction rolls back after write ${n}`, async t => {
  const f = await unitFixture(t, { binding: { _capacity_profile: 'expanded-v1' } });
  const u = unit(...Array.from({ length: 5 }, () => f.create('effects'))); f.control.fault = `after_write_${n}`;
  assert.equal((await f.bound.commit(u))._ok, false); assert.equal(await f.count('effects'), 0);
});

native('final expiry/schema checks abort and postcommit acknowledgement failure is uncertain', async t => {
  const f = await unitFixture(t), u = unit(f.create('effects'));
  f.control.hook = p => { if (p === 'before_commit') f.control.now = 2000; };
  assert.equal(errorCode(await f.bound.commit({ ...u, _valid_until: 2000 })), 'E_ENTITY_LOCAL_UNIT_EXPIRED');
  assert.equal(await f.count('effects'), 0); f.control.hook = undefined; f.control.now = 1000; f.control.fault = 'after_commit';
  assert.equal(errorCode(await f.bound.commit(u)), 'E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN'); assert.equal(await f.count('effects'), 1);
});

native('committed malformed result is uncertain before notification or confirmed attestation', async t => {
  const f = await unitFixture(t), original = MongoEntityProvider.commitLocalUnit, u = unit(f.create('effects'));
  MongoEntityProvider.commitLocalUnit = async (...args) => { const r = await original.apply(MongoEntityProvider, args); r._records[0]._record.amount = 999; return r; };
  try { const r = await f.bound.commit(u); assert.equal(errorCode(r), 'E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN'); assert.equal(r._result._durability_attestation, undefined); }
  finally { MongoEntityProvider.commitLocalUnit = original; }
  assert.equal((await f.read('effects', u._records[0]._id)).amount, 1);
});

native('Hash/default exact results reuse strict create-and-preserve policy and reject coercion', async t => {
  const f = await unitFixture(t, { definitions: [definition('effects', false, { password: { _type: 'Hash', _required: true },
    enabled: { _type: 'Boolean', _default: true } })], binding: { _hash_policy: 'create-and-preserve-v1' } });
  const a = f.create('effects', undefined, { password: 'synthetic-secret' });
  assert.equal((await f.bound.commit(unit(a)))._ok, true); const row = await f.read('effects', a._id);
  assert.match(row.password, /^\$2[aby]\$10\$/); assert.equal(row.enabled, true);
  assert.equal((await f.bound.commit(unit({ _entity: 'effects', _id: a._id, _expect: row, _update: { amount: 2 } })))._ok, true);
  assert.equal((await f.read('effects', a._id)).password, row.password);
  assert.equal((await f.bound.commit(unit(f.create('effects', undefined, { amount: '2', password: 'synthetic' }))))._ok, false);
  assert.equal((await f.bound.commit(unit(f.create('effects', undefined, { password: row.password }))))._ok, false);
});

native('native schema/index drift and changed store identity fail closed without repair', async t => {
  const f = await unitFixture(t); await f.collection('effects').dropIndex('amount_1');
  assert.equal((await f.bound.commit(unit(f.create('effects'))))._ok, false);
  await assert.rejects(f.providers.get('effects').add({ key: 'ordinary' }));
  assert.equal((await f.collection('effects').listIndexes().toArray()).some(i => i.name === 'amount_1'), false);
});

native('implicit Mongoose array defaults cannot alter exact absent fields after native unit storage', async t => {
  const f = await unitFixture(t, { definitions: [definition('effects', false, { tags: { _type: 'Array' } })] });
  const a = f.create('effects'); assert.equal((await f.bound.commit(unit(a)))._ok, true);
  const row = await f.read('effects', a._id); assert.equal(Object.hasOwn(row, 'tags'), false);
  assert.equal((await f.bound.commit(unit({ _entity: 'effects', _id: row._id, _expect: row, _update: { amount: 2 } })))._ok, true);
});

native('lease owner/epoch/version and final expiry reject; notifications follow only validated commits', async t => {
  const f = await unitFixture(t, { definitions: [definition('effects', false, {
    _state: { _type: 'String' }, _owner_id: { _type: 'String' }, _owner_epoch: { _type: 'Number' },
    _version: { _type: 'Number' }, _lease_expires_at: { _type: 'Number' } })] });
  const owner = randomUUID(), a = f.create('effects', undefined, { _state: 'claimed', _owner_id: owner, _owner_epoch: 1, _version: 1, _lease_expires_at: 2000 });
  assert.equal((await f.bound.commit(unit(a)))._ok, true); const row = await f.read('effects', a._id), seen = [];
  const listener = _xem.on('xdb:create', payload => { if (payload._app_id === f.scope._app_id) seen.push(payload); });
  t.after(() => _xem.remove(listener));
  const lease = { _entity: 'effects', _id: row._id, _owner_id: owner, _owner_epoch: 1, _version: 1 };
  for (const bad of [{ _owner_id: randomUUID() }, { _owner_epoch: 2 }, { _version: 2 }]) {
    const r = await f.bound.commit({ ...unit({ _entity: 'effects', _id: row._id, _expect: row }, f.create('effects')), _lease: { ...lease, ...bad } });
    assert.equal(errorCode(r), 'E_ENTITY_LOCAL_UNIT_FENCED');
  }
  f.control.hook = point => { if (point === 'before_commit') f.control.now = 2000; };
  assert.equal(errorCode(await f.bound.commit({ ...unit({ _entity: 'effects', _id: row._id, _expect: row }, f.create('effects')), _lease: lease })), 'E_ENTITY_LOCAL_UNIT_FENCED');
  assert.equal(seen.length, 0); f.control.hook = undefined; f.control.now = 1000;
  assert.equal((await f.bound.commit(unit(f.create('effects'))))._ok, true); assert.equal(seen.length, 1);
});

native('a local settings opt-out cannot register an unfenced raw-handle alias into an atomic store', async t => {
  const f = await unitFixture(t), name = `${f.descriptor.name}_legacy`;
  const original = configs.get(`entity_providers.mongo.${f.descriptor.name}`);
  configs.set(`entity_providers.mongo.${name}`, { _uri: original._uri, _db_name: f.descriptor.database });
  const d = f.descriptor.definitions[0], p = new MongoEntityProvider({ _definition: { ...d, _storage: { ...d._storage, _mongo: { _connection: name } } },
    _physical_identity: f.providers.get('effects').getPhysicalIdentity() });
  await assert.rejects(p.init(), e => e._code === 'E_ENTITY_MONGO_ATOMIC_UNSUPPORTED');
});
