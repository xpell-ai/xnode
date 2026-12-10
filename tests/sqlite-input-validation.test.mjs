import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { _x, _xem } from '../dist/index.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';

const flushEvents = () => new Promise(resolve => setImmediate(resolve));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-input-validation-'));
const manager = new XEntityManager({ _provider_runtime_context: { _work_folder: work } });
await _x.loadModuleAsync(manager);
after(() => fs.rmSync(work, { recursive: true, force: true }));
async function fixture(t) {
  const scope = { _app_id: 'input-' + randomUUID(), _env: 'test' };
  const command = (op, params = {}) => _x.execute({ _module: 'entity-manager', _op: op,
    _params: { ...scope, _entity: 'record', ...params } });
  const definition = { _id: 'record', _storage: { _provider: 'sqlite', _scope: 'app' }, _schema: {
    key: { _type: 'String', _required: true, _index: { _unique: true } },
    number: { _type: 'Number' }, indexed: { _type: 'Number', _index: true },
    object: { _type: 'Object' }, array: { _type: 'Array' }, optional: { _type: 'Number' },
    defaulted: { _type: 'Number', _default: 1.25 },
    legacy_default: { _type: 'Number', _default: '2.5' }, password: { _type: 'Hash' }
  } };
  assert.equal((await command('register', { _entity: definition }))._ok, true);
  const provider = [...manager._entities.values()][0]._provider;
  const events = [];
  const listeners = ['xdb:create', 'xdb:update'].map(name => _xem.on(name, data => {
    if (data._app_id === scope._app_id) events.push({ name, data });
  }));
  t.after(async () => {
    for (const listener of listeners) _xem.remove(listener);
    try { await command('unregister'); }
    finally { await provider.dispose(); }
  });
  const seedResult = await command('add', { _data: { key: 'seed', number: 3, indexed: 3,
    object: { original: true }, array: [3] } });
  assert.equal(seedResult._ok, true);
  const seed = seedResult._result._record;
  await flushEvents(); events.length = 0;
  const snapshot = async () => ({
    rows: provider._db.prepare(`SELECT * FROM "${provider._table_name}" ORDER BY _id`).all(),
    count: await provider.count(),
    indexes: provider._db.prepare('SELECT * FROM entity_provider_indexes ORDER BY field_name').all(),
    indexedRead: provider.getRecords(await provider.find({ indexed: 3 })),
    events: [...events]
  });
  async function reject(op, data, code) {
    const before = await snapshot();
    const result = await command(op === 'create' ? 'add' : 'update', op === 'create'
      ? { _data: { key: randomUUID(), ...data } }
      : { _filter: { _id: seed._id }, _updates: data });
    assert.equal(result._ok, false);
    if (code) assert.equal(result._result._code, code);
    await flushEvents();
    assert.deepEqual(await snapshot(), before, 'rejected input changed native rows, projections, indexes, count or events');
    return result;
  }
  return { provider, command, reject, seed, events };
}

for (const op of ['create', 'update']) {
  test(`${op}: normalized infinities reject before native effects; NaN still rejects`, async t => {
    const f = await fixture(t);
    for (const field of ['number', 'indexed']) {
      for (const value of [Infinity, -Infinity, 'Infinity', '-Infinity', '1e309', '-1e309',
        JSON.parse('1e309'), { valueOf: () => Infinity }]) {
        await f.reject(op, { key: 'must-not-change', [field]: value }, 'E_ENTITY_SQLITE_INPUT_NUMBER');
      }
      for (const value of [NaN, 'NaN', undefined]) await f.reject(op, { [field]: value });
    }
  });

  test(`${op}: non-finite Object/Array leaves reject without losing JSON data`, async t => {
    const f = await fixture(t);
    for (const value of [Infinity, -Infinity, NaN]) {
      await f.reject(op, { indexed: 4, object: { nested: { value }, array: [value] } }, 'E_ENTITY_SQLITE_INPUT_NUMBER');
      await f.reject(op, { array: [{ nested: [value] }] }, 'E_ENTITY_SQLITE_INPUT_NUMBER');
      await f.reject(op, { object: { value: new Number(value) } }, 'E_ENTITY_SQLITE_INPUT_NUMBER');
    }
    await f.reject(op, JSON.parse('{"object":{"overflow":1e309}}'), 'E_ENTITY_SQLITE_INPUT_NUMBER');
    await f.reject(op, JSON.parse('{"array":[-1e309]}'), 'E_ENTITY_SQLITE_INPUT_NUMBER');
    await f.reject(op, { object: { toJSON: () => ({ value: Infinity }) } }, 'E_ENTITY_SQLITE_INPUT_NUMBER');
  });

  test(`${op}: all undeclared own top-level keys reject with sanitized errors`, async t => {
    const f = await fixture(t);
    for (const key of ['unknown', 'constructor', 'toString', '__proto__', 'hasOwnProperty', 'synthetic-secret-field']) {
      const data = JSON.parse(`{"${key}":"synthetic-private-value"}`);
      const result = await f.reject(op, { indexed: 4, ...data }, 'E_ENTITY_SQLITE_INPUT_FIELD');
      assert.equal(JSON.stringify(result).includes('synthetic-private-value'), false);
      assert.equal(JSON.stringify(result).includes('synthetic-secret-field'), false);
    }
    await f.reject(op, { unknown: undefined }, 'E_ENTITY_SQLITE_INPUT_FIELD');
  });

  test(`${op}: existing finite numeric coercions and indexed readback remain valid`, async t => {
    const f = await fixture(t);
    for (const [value, expected] of [[1.125, 1.125], ['1.125', 1.125], [Number.MAX_VALUE, Number.MAX_VALUE],
      [0, 0], [-0, 0], ['', 0], [true, 1], [false, 0], ['0x10', 16], [[], 0], [[2.5], 2.5]]) {
      const result = await f.command(op === 'create' ? 'add' : 'update', op === 'create'
        ? { _data: { key: randomUUID(), number: value, indexed: value } }
        : { _filter: { _id: f.seed._id }, _updates: { number: value, indexed: value } });
      assert.equal(result._ok, true);
      const id = op === 'create' ? result._result._record._id : f.seed._id;
      const stored = await f.provider.get(id);
      assert.equal(stored.number, expected); assert.equal(stored.indexed, expected);
      const column = f.provider._indexed_fields.find(field => field._field_name === 'indexed')._column_name;
      const projected = f.provider._db.prepare(`SELECT "${column}" AS value FROM "${f.provider._table_name}" WHERE _id=?`).get(id);
      assert.equal(projected.value, expected);
    }
    await flushEvents(); assert.equal(f.events.length, 11);
  });

  test(`${op}: arbitrary nested keys, explicit JSON null and string literals remain valid`, async t => {
    const f = await fixture(t);
    const object = JSON.parse('{"__proto__":{"free":1},"constructor":2,"anything":{"fraction":1.25,"value":null},"text":"Infinity"}');
    const array = [null, { arbitrary: 'NaN', nested: [1.5] }];
    const result = await f.command(op === 'create' ? 'add' : 'update', op === 'create'
      ? { _data: { key: randomUUID(), object, array } }
      : { _filter: { _id: f.seed._id }, _updates: { object, array } });
    assert.equal(result._ok, true);
    const stored = await f.provider.get(op === 'create' ? result._result._record._id : f.seed._id);
    assert.deepEqual(stored.object, object); assert.deepEqual(stored.array, array);
    assert.equal({}.free, undefined);
  });
}

test('create preserves defaults, omission/null, legacy IDs and allowed system timestamps', async t => {
  const f = await fixture(t);
  const result = await f.command('add', { _data: { key: 'legacy', _id: 'legacy-explicit-id', optional: null,
    _created_at: '2020-01-01T00:00:00.000Z', _updated_at: '2020-02-01T00:00:00.000Z' } });
  assert.equal(result._ok, true);
  const row = result._result._record;
  assert.equal(row._id, 'legacy-explicit-id'); assert.equal(row.optional, null);
  assert.equal(row.defaulted, 1.25); assert.equal(row.legacy_default, '2.5');
  assert.equal(Object.hasOwn(row, 'number'), false);
  assert.equal(row._created_at, '2020-01-01T00:00:00.000Z');
  assert.equal(row._updated_at, '2020-02-01T00:00:00.000Z');
  await f.reject('update', { optional: null });
  await f.reject('update', { _id: 'another-id' });
  await f.reject('update', { _created_at: '2021-01-01T00:00:00.000Z' });
  assert.equal((await f.command('update', { _filter: { _id: row._id },
    _updates: { _updated_at: '2021-01-01T00:00:00.000Z' } }))._ok, true);
  assert.equal((await f.provider.get(row._id))._created_at, row._created_at);
});

test('ordinary Hash plaintext/prehashed handling and unique rejection remain unchanged', async t => {
  const f = await fixture(t);
  const first = await f.command('add', { _data: { key: 'hashed', password: 'synthetic-only' } });
  assert.equal(first._ok, true);
  const hash = first._result._record.password;
  assert.equal(bcrypt.getRounds(hash), 10); assert.equal(await bcrypt.compare('synthetic-only', hash), true);
  const second = await f.command('add', { _data: { key: 'prehashed', password: hash } });
  assert.equal(second._ok, true); assert.equal(second._result._record.password, hash);
  await f.reject('create', { key: 'seed' }, 'E_ENTITY_SQLITE_CONSTRAINT');
});
