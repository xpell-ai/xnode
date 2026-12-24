import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from 'pg';
import { ownerFixture } from './postgresql-owner-fixture.mjs';

async function subject(t) {
  const f = await ownerFixture(t, { version: 4, acquire: false });
  const c = await f.client('owner');
  const table = id => 'xpell73."' + f.inventory._layouts.find(l => l._definition._id === id)._table + '"';
  const fence = async () => (await c.query('SELECT owner_id, epoch::int AS epoch FROM xpell73.ep_fence')).rows[0];
  const empty = async () => {
    for (const d of f.definitions) assert.equal((await c.query('SELECT 1 FROM ' + table(d._id))).rowCount, 0);
  };
  const acquire = () => f.manager.acquirePostgreSQLStoreOwner(f.options);
  const unchanged = async () => { assert.deepEqual(await fence(), { owner_id: null, epoch: 0 }); await empty(); };
  return { f, c, table, fence, acquire, empty, unchanged };
}

for (const [entity, privilege] of [['effects','SELECT'],['effects','INSERT'],['effects','UPDATE'],
  ['keys','DELETE'],['receipts','INSERT'],['reference','SELECT']]) {
  test('missing mandatory ' + entity + ' ' + privilege + ' refuses before commit and permits repair', async t => {
    const { f, c, table, unchanged, acquire, fence } = await subject(t);
    const target = privilege + ' ON ' + table(entity);
    await c.query('REVOKE ' + target + ' FROM ' + f.role);
    await assert.rejects(acquire, e => /^E_ENTITY_POSTGRESQL_/.test(e._code));
    await unchanged();
    await c.query('GRANT ' + target + ' TO ' + f.role);
    const owner = await acquire();
    const pause = await owner.quiesce();
    owner.resume(pause);
    assert.equal((await fence()).epoch, 1);
  });
}
test('optional INSERT is unnecessary on a reference and its write mask remains denied', async t => {
  const { f, c, table, acquire, empty } = await subject(t);
  await c.query('REVOKE INSERT ON ' + table('reference') + ' FROM ' + f.role);
  const owner = await acquire();
  await assert.rejects(() => f.bind({_owner_context:owner._context, _entities:[{_entity:'reference', _write:true}]}));
  await empty();
});

for (const fault of ['append-column','owner-column','partial-insert','delegation','inheritance','owner-role','partial-policy','duplicate','batch']) {
  test('refuse incomplete or excessive authority ' + fault, async t => {
    const { f, c, table, acquire, unchanged } = await subject(t);
    const col = id => '"' + f.inventory._layouts.find(l => l._definition._id === id)._row_key + '"';
    if (fault === 'append-column') await c.query('GRANT UPDATE (' + col('receipts') + ') ON ' + table('receipts') + ' TO ' + f.role);
    if (fault === 'owner-column') await c.query('GRANT SELECT (' + col('effects') + ') ON ' + table('effects') + ' TO ' + f.leaseRole);
    if (fault === 'partial-insert') {
      await c.query('REVOKE INSERT ON ' + table('effects') + ' FROM ' + f.role);
      await c.query('GRANT INSERT (' + col('effects') + ') ON ' + table('effects') + ' TO ' + f.role);
    }
    if (fault === 'delegation') await c.query('GRANT INSERT ON ' + table('effects') + ' TO ' + f.role + ' WITH GRANT OPTION');
    if (fault === 'inheritance') await f.admin.query('GRANT ' + f.verificationRole + ' TO ' + f.role);
    if (fault === 'owner-role') f.options._owner_connection_string_env = f.runtimeEnv;
    if (fault === 'partial-policy') f.options._entities.pop();
    if (fault === 'duplicate') f.options._entities.push(f.options._entities[0]);
    if (fault === 'batch') f.options._startup_schema_batch = true;
    await assert.rejects(acquire, e => /^E_ENTITY_/.test(e._code));
    await unchanged();
  });
}

for (const phase of ['inventory','lock','update','after-commit']) for (const change of ['trigger','schema','grant']) {
  test(phase + ' refuses ' + change + ' drift with exact fence disposition', async t => {
    const { f, c, table, acquire, unchanged, fence, empty } = await subject(t);
    const sql = {trigger:'ALTER TABLE ' + table('effects') + ' DISABLE TRIGGER USER',
      schema:'ALTER TABLE ' + table('effects') + ' ADD COLUMN unexpected text',
      grant:'REVOKE INSERT ON ' + table('effects') + ' FROM ' + f.role}[change];
    const mark = {inventory:'AS inventory FROM',lock:'pg_try_advisory_lock',update:'SET owner_id=$1,epoch=$2'}[phase];
    const query = Client.prototype.query;
    let injected = false;
    if (mark) t.mock.method(Client.prototype, 'query', async function(q, ...args) {
      const r = await query.call(this,q,...args);
      if (!injected && String(q?.text ?? q).includes(mark)) { injected = true; await c.query(sql); }
      return r;
    });
    if (mark) {
      await assert.rejects(acquire, e => /^E_ENTITY_POSTGRESQL_/.test(e._code));
      assert.ok(injected);
      await unchanged();
    } else {
      const o = await acquire(), before = await fence();
      assert.equal(before.epoch,1);
      await c.query(sql);
      await assert.rejects(() => o.quiesce());
      assert.throws(() => o.assertOwned());
      assert.deepEqual(await fence(),before);
      await empty();
    }
  });
}
