import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import XDBObject from '../dist/XDB/XDBObject.js';
import { MongoEntityProvider } from '../dist/XEntityManager/MongoEntityProvider.js';
import { MongoConnections } from '../dist/XEntityManager/MongoConnectionManager.js';
import { resolve_entity_scope_identity } from '../dist/XEntityManager/EntityScope.js';
import { _xs } from '@xpell/node-core';
import { resolveNativeLocalUnitBackend } from '../dist/XEntityManager/EntityLocalUnitBackend.js';
import { ENTITY_LOCAL_UNIT_CAPABILITIES } from '../dist/XEntityManager/EntityLocalUnit.js';

// Explicit opt-in only. Reuses the already-authorized standalone diagnostic DB.
const enabled = process.env.XNODE_MONGO_NATIVE_TEST === 'yes';
const uri = process.env.XNODE_MONGO_NATIVE_URI ?? 'mongodb://127.0.0.1:27018/xnode_mongo_diti_test?directConnection=true';
const native = (name, fn) => test(name, { skip: !enabled }, fn);
let admin;
if (enabled) {
  admin = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  assert.ok(await admin.db.collection('__stage1_run').findOne({ base: 'd128af11e44c4d96a65d727eb59b884ef45866b9' }),
    'Refuse an unrecognized database');
  process.env.XPELL_MONGO_URI = uri;
  MongoConnections._setConnectionFactoryForTest((target, options) => {
    assert.equal(target, uri);
    return mongoose.createConnection(target, { ...options, serverSelectionTimeoutMS: 5000 });
  });
}
after(async () => { if (enabled) { await MongoConnections.disconnectAll(); await admin.close(); } });
const schema = {
  key: { _type: 'String', _required: true, _index: { _unique: true } },
  value: { _type: 'Number', _index: true, _min: 0, _max: 10 },
  fixed: { _type: 'String', _immutable: true }, data: { _type: 'Object' }
};

native('standalone rejects native atomic requests explicitly while retaining CRUD and indexes', async t => {
  const f = await fixture(t); await f.provider.add({ key: 'standalone' }); const before = await f.snapshot();
  assert.equal(f.provider.getCapability('operation-atomic-writes')._supported, false);
  assert.equal(f.provider.getCapability('app-local-atomic-unit')._supported, false);
  const backend = resolveNativeLocalUnitBackend(new Map([[f.id, f.provider]]));
  await assert.rejects(backend.verify({ _clock: Date.now, _limits: ENTITY_LOCAL_UNIT_CAPABILITIES._profiles['standard-v1'],
    _revalidate: () => {}, _strict_final_checks: true }), e => e._code === 'E_ENTITY_MONGO_ATOMIC_UNSUPPORTED');
  assert.deepEqual(await f.snapshot(), before);
  const name = `atomic_${randomUUID()}`, original = _xs.getPath.bind(_xs), database = admin.db.databaseName;
  _xs.getPath = (path, fallback) => path === `entity_providers.mongo.${name}` ? { _uri: uri, _db_name: database,
    _transactions: { _store_id: randomUUID(), _replica_set: 'unsupported_standalone', _database: database, _timeout_ms: 5000 } } : original(path, fallback);
  const collections = (await admin.db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).sort();
  try { await assert.rejects(MongoEntityProvider.initializeAtomicStore([{ _definition: { ...f.definition, _storage: { ...f.definition._storage, _mongo: { _connection: name } } },
    _physical_identity: f.physical }]), e => e._code === 'E_ENTITY_MONGO_ATOMIC_UNSUPPORTED'); }
  finally { _xs.getPath = original; }
  assert.deepEqual((await admin.db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name).sort(), collections);
});
async function fixture(t, fields = schema, initialize = true) {
  const id = `mongo_${randomUUID()}`;
  const physical = resolve_entity_scope_identity({ _app_id: 'mongo-regression', _env: 'test', _entity_id: id,
    _provider: 'mongo', _storage_scope: 'app' });
  const definition = { _id: id, _storage: { _provider: 'mongo', _scope: 'app' }, _schema: fields };
  const make = () => new MongoEntityProvider({ _definition: definition, _physical_identity: physical });
  const provider = make(), raw = admin.db.collection(physical._physical_entity_name);
  t.after(async () => {
    try { await raw.drop(); } catch (error) { if (error.code !== 26) throw error; }
  });
  if (initialize) await provider.init();
  const snapshot = async () => ({ rows: await raw.find().sort({ _id: 1 }).toArray(),
    indexes: await raw.listIndexes().toArray() });
  return { id, provider, definition, physical, raw, make, snapshot };
}

native('new collection has ready native indexes; generated ID never declares a redundant index', async t => {
  const f = await fixture(t), indexes = await f.raw.listIndexes().toArray();
  assert.equal(indexes.filter(i => Object.hasOwn(i.key, '_id')).length, 1);
  assert.equal(indexes.find(i => i.key._id === 1).name, '_id_');
  assert.equal(indexes.find(i => i.key.key === 1).unique, true);
  await f.provider.add({ key: 'one' });
  const before = await f.snapshot();
  await assert.rejects(f.provider.add({ key: 'one' }));
  assert.deepEqual(await f.snapshot(), before);
});

native('existing collection with missing indexes rejects without building or repairing indexes', async t => {
  const f = await fixture(t, schema, false);
  await admin.db.createCollection(f.physical._physical_entity_name);
  const before = await f.snapshot();
  await assert.rejects(f.provider.init(), e => e._code === 'E_ENTITY_MONGO_SCHEMA_MISMATCH');
  assert.deepEqual(await f.snapshot(), before);
});

native('incompatible index metadata does not change the live provider or native indexes', async t => {
  const f = await fixture(t);
  const before = await f.snapshot(), old = structuredClone(f.provider.getSchema());
  for (const edit of [s => { s.key._index = true; }, s => { delete s.key._index; }]) {
    const next = structuredClone(f.definition); edit(next._schema);
    await assert.rejects(f.provider.syncSchema(next), e => e._code === 'E_ENTITY_MONGO_SCHEMA_MISMATCH');
    assert.deepEqual(await f.snapshot(), before); assert.deepEqual(f.provider.getSchema(), old);
  }
});

native('canonical timestamps preserve supplied create values, update consistently and support range/sort', async t => {
  const f = await fixture(t);
  const row = await f.provider.add({ _id: 'legacy-id', key: 'one',
    _created_at: '2020-01-01T00:00:00.000Z', _updated_at: '2020-02-01T00:00:00.000Z' });
  assert.equal(row._created_at, '2020-01-01T00:00:00.000Z');
  assert.equal(row._updated_at, '2020-02-01T00:00:00.000Z');
  const stored = await f.raw.findOne({ _id: row._id });
  assert.ok(stored._created_at instanceof Date); assert.equal(Object.hasOwn(stored, 'createdAt'), false);
  assert.equal((await f.provider.find({ _created_at: { _gte: '2019-01-01' } }))._data.length, 1);
  await f.provider.update({ _id: row._id }, { value: 2 });
  const next = await f.provider.get(row._id);
  assert.equal(next._created_at, row._created_at); assert.notEqual(next._updated_at, row._updated_at);
});

native('legacy Mongo documents reject explicit reinitialization without timestamp conversion', async t => {
  const f = await fixture(t);
  await f.raw.insertOne({ _id: 'old', key: 'old', createdAt: new Date(), updatedAt: new Date() });
  const before = await f.snapshot();
  await assert.rejects(f.make().init(), e => e._code === 'E_ENTITY_MONGO_SCHEMA_MISMATCH');
  assert.deepEqual(await f.snapshot(), before);
});

native('legacy XDBObject defaults retain camelCase timestamps and automatic-index options', async t => {
  const f = await fixture(t, schema, false);
  const object = new XDBObject({ _name: f.id, _model_name: `legacy_${f.id}`, _collection_name: f.physical._physical_entity_name,
    _mongoose_connection: admin, _schema: { name: { type: String, enum: ['legacy'] } } });
  await object._model.init();
  await object.addRaw({ name: 'legacy' });
  const row = await f.raw.findOne({ name: 'legacy' });
  assert.ok(row.createdAt instanceof Date); assert.ok(row.updatedAt instanceof Date);
  assert.equal(Object.hasOwn(row, '_created_at'), false);
  assert.equal(object._model.schema.options.autoIndex, true);
  assert.equal(object._model.schema.options.timestamps, true);
  await object.updateManyRaw({ name: 'legacy' }, { name: 'legacy-unvalidated' });
  assert.equal(await f.raw.countDocuments({ name: 'legacy-unvalidated' }), 1, 'legacy validators remain off');
  const before = await f.snapshot();
  await assert.rejects(object.updateManyRaw({ name: 'legacy-unvalidated' }, { name: 'invalid' }, { _run_validators: true }));
  assert.deepEqual(await f.snapshot(), before);
});

for (const filter of [undefined, null, [], {}, { key: {} }, { key: { _eq: { $ne: 'x' } } },
  { key: { _in: [{ $ne: 'x' }] } }, { key: { _eq: 'one', _gt: 'a' } }, { unknown: 'x' }]) {
  native(`unsafe direct mutation filter ${JSON.stringify(filter)} preserves records/indexes`, async t => {
    const f = await fixture(t); await f.provider.add({ key: 'one' }); await f.provider.add({ key: 'two' });
    const before = await f.snapshot();
    await assert.rejects(f.provider.update(filter, { value: 2 })); await assert.rejects(f.provider.delete(filter));
    assert.deepEqual(await f.snapshot(), before);
  });
}

native('unknown/operator/immutable/invalid JSON input rejects with sanitized errors and no effects', async t => {
  const f = await fixture(t); const row = await f.provider.add({ key: 'one', fixed: 'original' });
  for (const update of [{ 'synthetic-private-field': 'synthetic-private-value' }, { $unset: { key: 1 } },
    { _id: 'changed' }, { _created_at: '2000-01-01' }, { fixed: 'changed' }, { value: '1e309' },
    { data: { nested: [NaN] } }, { data: { toJSON: () => ({ bad: Infinity }) } }]) {
    const before = await f.snapshot();
    await assert.rejects(f.provider.update({ _id: row._id }, update), error => {
      const text = JSON.stringify(error); assert.equal(text.includes('synthetic-private'), false); return true;
    });
    assert.deepEqual(await f.snapshot(), before);
  }
});

native('update validators reject bounds even when no record matches; valid finite fractions remain valid', async t => {
  const f = await fixture(t); const row = await f.provider.add({ key: 'one', value: '1.25' });
  assert.equal(row.value, 1.25);
  const before = await f.snapshot();
  await assert.rejects(f.provider.update({ _id: 'missing' }, { value: -1 }));
  assert.deepEqual(await f.snapshot(), before);
});

native('final cast numeric values cannot become non-finite after preliminary validation', async t => {
  const f = await fixture(t); const row = await f.provider.add({ key: 'one', value: 1 });
  const unstable = () => { let calls=0; return { valueOf: () => ++calls === 1 ? 1 : Infinity }; };
  const before=await f.snapshot();
  await assert.rejects(f.provider.add({ key: 'two', value: unstable() }));
  await assert.rejects(f.provider.update({ _id: row._id }, { value: unstable() }));
  assert.deepEqual(await f.snapshot(),before);
});

native('default/reverse/explicit/direct-ID ordering, zero limit and reconnect retain stable pages', async t => {
  const f = await fixture(t);
  for (const _id of ['z', 'a', 'é', 'א']) await f.provider.add({ _id, key: _id, value: 2,
    _created_at: '2020-01-01T00:00:00.000Z' });
  const expected = ['z', 'a', 'é', 'א'].sort((a,b) => Buffer.compare(Buffer.from(a),Buffer.from(b)));
  for (const provider of [f.provider, f.make()]) {
    await provider.init();
    for (const [options, direction] of [[{},1],[{_reverse_order:true},-1],
      [{_sort:{_sort_by:'value'},_reverse_order:true},1],[{_sort:{_sort_by:'_id',_sort_order:'desc'}},-1]]) {
      const ids = direction === 1 ? expected : [...expected].reverse();
      const all=[]; for(let skip=0;skip<4;skip+=2)all.push(...(await provider.find({}, {...options,_skip:skip,_limit:2}))._data.map(r=>r._id));
      assert.deepEqual(all,ids);
    }
    const zero=await provider.find({}, {_limit:0});assert.equal(zero._data.length,0);assert.equal(zero._meta._total_records,4);
  }
});

native('optional unique-index semantics stay unchanged and never acquire partial/sparse options', async t => {
  const f = await fixture(t, { optional: { _type: 'String', _index: { _unique: true } } });
  await f.provider.add({}); const before=await f.snapshot(); await assert.rejects(f.provider.add({}));
  assert.deepEqual(await f.snapshot(), before);
  const index=(await f.raw.listIndexes().toArray()).find(i=>i.key.optional===1);
  assert.equal(index.sparse,undefined);assert.equal(index.partialFilterExpression,undefined);
});

for (const [label, types] of [
  ['padded', { number: ' NuMbEr ', array: ' ArRaY ', object: ' ObJeCt ', hash: ' HaSh ' }],
  ['canonical', { number: 'Number', array: 'Array', object: 'Object', hash: 'Hash' }]
]) {
  native(`review blocker: consistent field types (${label}) and valid-value controls`, async t => {
    const f = await fixture(t, { key: schema.key, value: { _type: types.number, _index: true },
      list: { _type: types.array }, data: { _type: types.object }, password: { _type: types.hash } });
    const row = await f.provider.add({ key: 'one', value: '1.25', list: [1, null],
      data: { arbitrary: { kept: true } }, password: 'synthetic-only' });
    assert.equal(row.value, 1.25); assert.deepEqual(row.list, [1, null]);
    assert.deepEqual(row.data, { arbitrary: { kept: true } });
    assert.notEqual(row.password, 'synthetic-only'); assert.equal(await bcrypt.compare('synthetic-only', row.password), true);
    const matching = await f.provider.applyHashFilter(await f.provider.find({ key: 'one' }), { password: 'synthetic-only' });
    assert.equal(matching._data.length, 1);
    const before = await f.snapshot();
    for (const invalid of [{ value: Infinity }, { value: '1e309' }, { list: [NaN] }, { data: { bad: -Infinity } }]) {
      await assert.rejects(f.provider.add({ key: 'two', ...invalid }));
      await assert.rejects(f.provider.update({ _id: row._id }, invalid));
      assert.deepEqual(await f.snapshot(), before);
    }
    const unstable = () => { let calls = 0; return { valueOf: () => ++calls === 1 ? 1 : Infinity }; };
    await assert.rejects(f.provider.add({ key: 'two', value: unstable() }));
    await assert.rejects(f.provider.update({ _id: row._id }, { value: unstable() }));
    await assert.rejects(f.provider.find({ data: 'not-a-scalar-field' }));
    await assert.rejects(f.provider.find({}, { _sort: { _sort_by: 'password' } }));
    assert.deepEqual(await f.snapshot(), before);
    assert.equal((await f.provider.find({ value: { _eq: '1.25' } }))._data.length, 1);
  });
}

native('review blocker: invalid timestamp definitions reject before schema or record effects', async t => {
  const f = await fixture(t); await f.provider.add({ key: 'one', value: 1 });
  const before = await f.snapshot(), old = structuredClone(f.provider.getSchema());
  const edits = [
    { _created_at: { _type: 'String' } }, { _updated_at: { _type: 'String' } },
    { _created_at: { _type: 'Number' } }, { _updated_at: null },
    { _created_at: { _type: 'Date', _immutable: false } },
    { _updated_at: { _type: 'Date', _immutable: true } },
    { _updated_at: { _type: 'Date', _immutable: 'false' } }
  ];
  const connect = MongoConnections.connect;
  let connectionCalls = 0;
  MongoConnections.connect = async function(...args) { connectionCalls++; return connect.apply(this, args); };
  try {
    for (const edit of edits) {
      const id = `invalid_${randomUUID()}`;
      const physical = resolve_entity_scope_identity({ _app_id: 'mongo-regression', _env: 'test', _entity_id: id,
        _provider: 'mongo', _storage_scope: 'app' });
      const invalid = { _id: id, _storage: { _provider: 'mongo', _scope: 'app' }, _schema: { ...schema, ...edit } };
      assert.throws(() => new MongoEntityProvider({ _definition: invalid, _physical_identity: physical }),
        e => e._code === 'E_ENTITY_MONGO_SCHEMA_UNSUPPORTED');
      assert.equal(await admin.db.listCollections({ name: physical._physical_entity_name }).next(), null);
      const changed = structuredClone(f.definition); Object.assign(changed._schema, edit);
      await assert.rejects(f.provider.syncSchema(changed), e => e._code === 'E_ENTITY_MONGO_SCHEMA_UNSUPPORTED');
      assert.equal(connectionCalls, 0); assert.deepEqual(await f.snapshot(), before);
      assert.deepEqual(f.provider.getSchema(), old);
    }
  } finally { MongoConnections.connect = connect; }
});

native('review blocker: omitted and explicit Date timestamp definitions remain valid', async t => {
  for (const timestamps of [{}, { _created_at: { _type: 'Date' }, _updated_at: { _type: 'Date' } },
    { _created_at: { _type: ' DaTe ', _immutable: true }, _updated_at: { _type: ' dAtE ', _immutable: false } }]) {
    const f = await fixture(t, { ...schema, ...timestamps });
    const row = await f.provider.add({ key: 'one', value: 1,
      _created_at: '2020-01-01T00:00:00.000Z', _updated_at: '2020-02-01T00:00:00.000Z' });
    const raw = await f.raw.findOne({ _id: row._id });
    assert.ok(raw._created_at instanceof Date); assert.ok(raw._updated_at instanceof Date);
    await f.provider.update({ _id: row._id }, { value: 2 });
    const next = await f.provider.get(row._id);
    assert.equal(next._created_at, row._created_at); assert.notEqual(next._updated_at, row._updated_at);
    await f.make().init();
  }
});
