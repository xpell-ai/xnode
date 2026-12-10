import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SQLiteEntityProvider } from '../dist/XEntityManager/SQLiteEntityProvider.js';
import { resolve_entity_scope_identity } from '../dist/XEntityManager/EntityScope.js';
import { _x } from '../dist/index.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';

// SQLite's existing BINARY text comparison is UTF-8 byte order, not localeCompare.
const binary = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const compare = (a, b) => a == null ? (b == null ? 0 : -1) : b == null ? 1
  : typeof a === 'number' ? Math.sign(a - b) : binary(a, b);
const ids = ['legacy-z', 'legacy-a', 'Z', 'a', 'Ä', 'é', 'א', '😀', '𐀀', '\uE000', 'legacy-0', 'legacy-b'];
const inputs = ids.map((_id, i) => ({ _id, required: 1, group: i % 2 ? 'odd' : 'even',
  _created_at: i < 8 ? '2026-01-01T00:00:00.000Z' : '2026-02-01T00:00:00.000Z',
  _updated_at: '2026-03-01T00:00:00.000Z',
  ...(i === 0 ? {} : i === 1 ? { number: null, text: null }
    : { number: i < 7 ? 5 : 9, text: ['A', 'a', 'é', 'Ä', 'א', '😀'][i % 6] }) }));
const schema = { number: { _type: 'Number', _index: true }, text: { _type: 'String', _index: true },
  required: { _type: 'Number', _required: true, _index: true }, group: { _type: 'String', _index: true } };

async function fixture(t, backwards = false, rows = inputs) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-ordering-'));
  const definition = { _id: 'ordering', _storage: { _provider: 'sqlite',
    _sqlite: { _db_path: path.join(work, 'fixture.sqlite') } }, _schema: schema };
  const identity = resolve_entity_scope_identity({ _app_id: 'ordering', _env: 'test',
    _entity_id: 'ordering', _provider: 'sqlite', _storage_scope: 'app' });
  const make = () => new SQLiteEntityProvider({ _definition: definition, _physical_identity: identity });
  let provider = make(); await provider.init();
  t.after(async () => { await provider.dispose(); fs.rmSync(work, { recursive: true, force: true }); });
  for (const row of backwards ? [...rows].reverse() : rows) await provider.add(row);
  const snapshot = () => ({
    rows: provider._db.prepare(`SELECT * FROM "${provider._table_name}" ORDER BY _id`).all(),
    schema: provider._db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all(),
    identity: provider.getDebugStats()._physical_entity_name
  });
  return { get provider() { return provider; }, snapshot,
    reopen: async () => { await provider.dispose(); provider = make(); await provider.init(); } };
}

const cases = [
  ['number ascending', { _sort: { _sort_by: 'number', _sort_order: 'asc' } }, 'number', 1],
  ['number descending', { _sort: { _sort_by: 'number', _sort_order: 'desc' } }, 'number', -1],
  ['text ascending', { _sort: { _sort_by: 'text', _sort_order: 'asc' } }, 'text', 1],
  ['text descending', { _sort: { _sort_by: 'text', _sort_order: 'desc' } }, 'text', -1],
  ['all equal required values ascending', { _sort: { _sort_by: 'required', _sort_order: 'asc' } }, 'required', 1],
  ['all equal required values descending', { _sort: { _sort_by: 'required', _sort_order: 'desc' } }, 'required', -1],
  ['default', {}, '_created_at', 1], ['reverse default', { _reverse_order: true }, '_created_at', -1],
  ['creation ascending', { _sort: { _sort_by: '_created_at', _sort_order: 'asc' } }, '_created_at', 1],
  ['creation descending', { _sort: { _sort_by: '_created_at', _sort_order: 'desc' } }, '_created_at', -1],
  ['update ascending', { _sort: { _sort_by: '_updated_at', _sort_order: 'asc' } }, '_updated_at', 1],
  ['update descending', { _sort: { _sort_by: '_updated_at', _sort_order: 'desc' } }, '_updated_at', -1],
  ['ID ascending', { _sort: { _sort_by: '_id', _sort_order: 'asc' } }, '_id', 1],
  ['ID descending', { _sort: { _sort_by: '_id', _sort_order: 'desc' } }, '_id', -1],
  ['explicit sort overrides reverse', { _sort: { _sort_by: 'number', _sort_order: 'asc' }, _reverse_order: true }, 'number', 1]
];
const expected = (rows, field, direction) => [...rows].sort((a, b) => direction *
  (compare(a[field], b[field]) || (field === '_id' ? 0 : binary(a._id, b._id)))).map(row => row._id);

for (const [name, options, field, direction] of cases) test(`${name}: ties and OFFSET pages are deterministic`, async t => {
  for (const backwards of [false, true]) {
    const f = await fixture(t, backwards), before = f.snapshot();
    for (const reopened of [false, true]) {
      if (reopened) await f.reopen();
      const p = f.provider;
      for (const filter of [{}, { group: 'even' }, { group: 'missing' }, { _id: 'legacy-a' }]) {
        const rows = inputs.filter(row => Object.entries(filter).every(([key, value]) => row[key] === value));
        const ordered = expected(rows, field, direction);
        for (let repeat = 0; repeat < 2; repeat++) {
          const full = await p.find(filter, options);
          assert.deepEqual(p.getRecords(full).map(row => row._id), ordered);
          assert.equal(full._meta._total_records, rows.length);
        }
        for (const limit of [1, 3, 5]) {
          const all = [];
          for (let skip = 0; skip < rows.length + limit; skip += limit) {
            const page = await p.find(filter, { ...options, _skip: skip, _limit: limit });
            assert.equal(page._meta._skip, skip); assert.equal(page._meta._limit, limit);
            assert.equal(page._meta._total_records, rows.length);
            assert.equal(page._meta._records, Math.min(limit, Math.max(0, rows.length - skip)));
            assert.deepEqual(p.getRecords(page).map(row => row._id), ordered.slice(skip, skip + limit));
            all.push(...p.getRecords(page).map(row => row._id));
          }
          assert.deepEqual(all, ordered); assert.equal(new Set(all).size, all.length);
        }
        // Read through existing table and primary-key scan paths without adding indexes.
        const where = p.buildWhere(filter), order = p.buildOrderBy(options);
        const primaryIndex = p._db.prepare(`PRAGMA index_list("${p._table_name}")`).all().find(index => index.origin === 'pk').name;
        for (const hint of [' NOT INDEXED', ` INDEXED BY "${primaryIndex}"`]) {
          const data = p._db.prepare(`SELECT _id FROM "${p._table_name}"${hint}${where._where}${order}`).all(...where._values);
          assert.deepEqual(data.map(row => row._id), ordered);
        }
      }
      assert.deepEqual(f.snapshot(), before, 'find/reopen changed persisted records or schema');
    }
  }
});

test('empty/single tables, zero limit, direct ID SQL and existing sort parsing/guards', async t => {
  for (const rows of [[], [inputs[0]]]) {
    const { provider: p } = await fixture(t, false, rows);
    for (const [, options] of cases) assert.deepEqual(p.getRecords(await p.find({}, options)).map(row => row._id), rows.map(row => row._id));
    const zero = await p.find({}, { _limit: 0 });
    assert.equal(zero._meta._total_records, rows.length); assert.equal(zero._meta._records, 0);
    for (const direction of ['asc', 'desc']) assert.equal(p.buildOrderBy({ _sort: {
      _sort_by: ' _id ', _sort_order: direction } }), ` ORDER BY "_id" ${direction.toUpperCase()}`);
    await assert.rejects(p.find({}, { _sort: {} }), error => error._code === 'E_ENTITY_SQLITE_QUERY_UNSUPPORTED');
    await assert.rejects(p.find({}, { _sort: { _sort_by: 'missing' } }), error => error._code === 'E_ENTITY_SQLITE_QUERY_UNSUPPORTED');
  }
  const { provider: p } = await fixture(t);
  for (const order of [undefined, 'unrecognized']) assert.deepEqual(p.getRecords(await p.find({}, {
    _sort: { _sort_by: 'number', _sort_order: order } })).map(row => row._id), expected(inputs, 'number', 1));
  assert.deepEqual(p.getRecords(await p.find({}, { _sort: { _sort_by: 'number', _sort_order: 'DESC' } }))
    .map(row => row._id), expected(inputs, 'number', -1));
});

test('EntityManager forwards ordering/metadata and preserves the direct-ID consumer scan', async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-ordering-manager-'));
  const manager = new XEntityManager({ _provider_runtime_context: { _work_folder: work } });
  await _x.loadModuleAsync(manager);
  const scope = { _app_id: 'ordering-' + randomUUID(), _env: 'test', _entity: 'ordering' };
  const command = (op, params = {}) => _x.execute({ _module: 'entity-manager', _op: op, _params: { ...scope, ...params } });
  t.after(async () => { try { await command('unregister'); } finally { fs.rmSync(work, { recursive: true, force: true }); } });
  assert.equal((await command('register', { _entity: { _id: 'ordering', _storage: { _provider: 'sqlite', _scope: 'app' }, _schema: schema } }))._ok, true);
  for (const row of inputs) assert.equal((await command('add', { _data: row }))._ok, true);
  for (const [, options, field, direction] of cases) {
    const result = await command('find', { ...options, _skip: 1, _limit: 4 });
    assert.equal(result._ok, true);
    const page = result._result._records;
    assert.deepEqual(page._data.map(row => row._id), expected(inputs, field, direction).slice(1, 5));
    assert.equal(page._meta._skip, 1); assert.equal(page._meta._limit, 4);
    assert.equal(page._meta._records, 4); assert.equal(page._meta._total_records, inputs.length);
  }
});
