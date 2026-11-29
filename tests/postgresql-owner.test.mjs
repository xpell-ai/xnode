import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ownerFixture } from './postgresql-owner-fixture.mjs';
import {assertPostgreSQLStoreOwner} from '../dist/index.js';
const code = r => r?._result?._code;
const record = (entity = 'effects', id = randomUUID()) => ({ _entity: entity, _id: id, _expect: null, _create: { _id: id, key: id, amount: 1 } });
const unit = (...rows) => ({ _unit_id: randomUUID(), _records: rows });
const fenced = e => e?._code === 'E_ENTITY_LOCAL_UNIT_FENCED';

async function actor(t, f) {
  const child = fork(fileURLToPath(new URL('./postgresql-owner-worker.mjs', import.meta.url)), [], {
    env: { ...process.env, XPELL_PG75_ACTOR: JSON.stringify({ config: f.config, options: f.options, definitions: f.definitions }) },
    stdio: ['ignore','pipe','pipe','ipc']
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('native owner actor deadline')), 15000);
    child.once('message', r => { clearTimeout(timer); resolve(r); });
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('exit', status => { clearTimeout(timer); if (status) reject(Error('native owner actor failed')); });
  });
  return result;
}

test('genuine owner issues epoch-v1 receipts; protected CRUD denied, owner-bound CRUD works', async t => {
  const f = await ownerFixture(t);
  assert.deepEqual(f.owner._ownership, { _mode: 'epoch-v1', _owner_id: f.owner._ownership._owner_id, _epoch: '1' });
  await f.owner.probe();assertPostgreSQLStoreOwner(f.owner);
  for(const fake of [{},structuredClone(f.owner._context),{...f.owner}])assert.throws(()=>assertPostgreSQLStoreOwner(fake),fenced);
  const bound = await f.bind(), create = record();
  assert.deepEqual(bound._durability_contract._ownership, f.owner._ownership);
  const result = await bound.commit(unit(create));
  assert.equal(result._ok, true); assert.equal(result._result._durability_attestation._commit, 'confirmed');
  assert.deepEqual(result._result._durability_attestation._ownership, f.owner._ownership);
  for (const entity of ['effects','receipts','reference']) {
    const id = randomUUID();
    const r = await f.command('add', { _entity: entity, _data: { _id: id, key: id, amount: 1 } });
    assert.equal(r._ok, false); assert.equal(code(r), 'E_ENTITY_LOCAL_UNIT_FENCED');
  }
  const key = randomUUID();
  assert.equal((await f.command('add', { _entity: 'keys', _data: { _id: key, key, amount: 1 } }))._ok, true);
  assert.equal((await f.command('update', { _entity: 'keys', _filter: { _id: key }, _updates: { amount: 2 } }))._ok, true);
  assert.equal((await f.command('delete', { _entity: 'keys', _filter: { _id: key } }))._ok, true);
  await assert.rejects(() => f.bind({ _entities: [{ _entity: 'reference', _write: true }] }), fenced);
});

test('missing and forged contexts cannot bind; physical aliases remain rejected', async t => {
  const f = await ownerFixture(t);
  await assert.rejects(() => f.bind({ _owner_context: undefined }), fenced);
  for (const fake of [{}, structuredClone(f.owner._context), JSON.parse(JSON.stringify(f.owner._context))])
    await assert.rejects(() => f.bind({ _owner_context: fake }), fenced);
  await assert.rejects(() => f.bind({ _entities: [{ _entity: 'effects', _write: true }, { _entity: ' effects ', _write: true }] }));
});

test('separate process ownership contender cannot advance epoch or become an owner', async t => {
  const f = await ownerFixture(t), r = await actor(t, f);
  assert.equal(r.ok, false); assert.equal(r.code, 'E_ENTITY_POSTGRESQL_OWNER_BUSY');
  const c = await f.client(); const before = (await c.query('SELECT epoch::text AS epoch FROM xpell73.ep_fence')).rows[0];
  assert.equal(before.epoch, '1'); await f.owner.probe();
});

test('native write quiescence blocks units and generic CRUD while ownership stays held', async t => {
  const f = await ownerFixture(t), bound = await f.bind(), prior=record();
  const saved=await bound.commit(unit(prior));assert.equal(saved._ok,true);
  const pause = await f.owner.quiesce();
  await f.owner.probe();
  const readonly=await f.bind();
  const guard=await readonly.commit(unit({_entity:'effects',_id:prior._id,_expect:saved._result._records[0]._record}));
  assert.equal(guard._ok,true,'read-only exact-record qualification remains possible during write quiescence');
  assert.equal((await bound.commit(unit(record())))._ok, false);
  const id = randomUUID();
  assert.equal((await f.command('add', { _entity: 'keys', _data: { _id: id, key: id, amount: 1 } }))._ok, false);
  const contender = await actor(t, f); assert.equal(contender.code, 'E_ENTITY_POSTGRESQL_OWNER_BUSY');
  assert.throws(() => f.owner.resume({}), fenced);
  f.owner.resume(pause); assert.throws(() => f.owner.resume(pause), fenced);
  assert.equal((await bound.commit(unit(record())))._ok, true);
});

test('dedicated-session loss revokes bindings and ordinary CRUD; surviving pool does not authorize writes', async t => {
  const f = await ownerFixture(t), bound = await f.bind();
  const waiting = new Promise(resolve => f.owner.onLost(resolve));
  const pid = (await f.admin.query('SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2', [f.db, f.leaseRole])).rows;
  assert.equal(pid.length, 1);
  await f.admin.query('SELECT pg_terminate_backend($1)', [pid[0].pid]);
  await Promise.race([waiting, new Promise((_, reject) => setTimeout(() => reject(Error('owner loss not observed')), 2500))]);
  assert.throws(() => f.owner.assertOwned(), fenced);
  assert.equal((await bound.commit(unit(record())))._ok, false);
  const id = randomUUID();
  assert.equal((await f.command('add', { _entity: 'keys', _data: { _id: id, key: id, amount: 1 } }))._ok, false);
  assert.ok(f.handle.diagnostics()._stores.some(s => s._total > 0), 'separate ordinary pool survives owner-session loss');
  const next = await actor(t, f); assert.equal(next.ok, true); assert.equal(next.epoch, '2');
});

test('least-privilege owner role cannot mutate business records or change store identity', async t => {
  const f = await ownerFixture(t), { Client } = await import('pg');
  const c = new Client({ connectionString: process.env[f.leaseEnv], ssl: false }); c.on('error', () => {}); await c.connect();
  await assert.rejects(() => c.query('UPDATE xpell73.ep_store SET store_id=$1', [randomUUID()]), e => e.code === '42501');
  const table = f.inventory._layouts[0]._table;
  await assert.rejects(() => c.query('DELETE FROM xpell73."' + table + '"'), e => e.code === '42501');
  await assert.rejects(() => c.query('UPDATE xpell73.ep_fence SET required=FALSE'), e => e.code === '42501');
  await c.end();
});


test('large persistent epoch stays exact above the JavaScript safe integer range', async t => {
  const f = await ownerFixture(t, { acquire: false }), c = await f.client('owner'), owner = randomUUID();
  const large = '9007199254740993';
  await c.query('UPDATE xpell73.ep_fence SET owner_id=$1,epoch=$2::bigint', [owner, large]);
  const acquired = await f.manager.acquirePostgreSQLStoreOwner(f.options);
  assert.equal(acquired._ownership._epoch, '9007199254740994');
  await acquired.close();
});

test('persistent epoch overflow refuses acquisition without changing it', async t => {
  const owner = randomUUID();
  const next = await ownerFixture(t, { acquire: false }), d = await next.client('owner');
  await d.query('UPDATE xpell73.ep_fence SET owner_id=$1,epoch=9223372036854775807', [owner]);
  await assert.rejects(() => next.manager.acquirePostgreSQLStoreOwner(next.options));
  assert.equal((await d.query('SELECT epoch::text AS epoch FROM xpell73.ep_fence')).rows[0].epoch, '9223372036854775807');
});

test('committed result corruption under a genuine fenced owner remains uncertain', async t => {
  const f = await ownerFixture(t), bound = await f.bind();
  const owned = [...f.manager._local_units.values()].at(-1), backend = owned._backend;
  let attempts = 0, events = 0;
  const broadcast = f.manager.broadcastEntityMutation; f.manager.broadcastEntityMutation = () => { events++; };
  try {
    for (const [label, corrupt] of [
      ['write-null', r => { r._records[0]._record = null; }],
      ['wrong-owner', r => { r._ownership._owner_id = randomUUID(); }],
      ['wrong-epoch', r => { r._ownership._epoch = '9007199254740995'; }],
      ['wrong-effect', r => { r._records[0]._record.amount = 2; }],
      ['missing-event', r => { r._changed = []; }]
    ]) await t.test(label, async () => {
      owned._backend = { ...backend, commit: async (...args) => {
        attempts++; const result = JSON.parse(JSON.stringify(await backend.commit(...args))); corrupt(result); return result;
      }};
      const op = record(), before = attempts, response = await bound.commit(unit(op));
      assert.equal(response._ok, false); assert.equal(code(response), 'E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN');
      assert.equal(attempts, before + 1); assert.equal(events, 0);
      const saved = await f.command('get', { _entity: 'effects', _id: op._id });
      assert.equal(saved._ok, true); assert.equal(saved._result._record.amount, 1, 'actual committed effect survives invalid acknowledgement');
      owned._backend = backend;
      const replay = await bound.commit(unit(op));
      assert.equal(replay._ok, false); assert.equal(code(replay), 'E_ENTITY_LOCAL_UNIT_CONFLICT');
    });
  } finally { owned._backend = backend; f.manager.broadcastEntityMutation = broadcast; }
});
