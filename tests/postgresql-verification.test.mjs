import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { fixture, isPGError } from './postgresql-fixture.mjs';
import { ownerFixture } from './postgresql-owner-fixture.mjs';
import { waitFor } from './postgresql-local-unit-fence-fixture.mjs';
import { migratePostgreSQLStore, verifyEntitySchema } from '../dist/XEntityManager/PostgreSQLSchema.js';
import { pgNamespace } from '../dist/XEntityManager/PostgreSQLRuntime.js';
import { quote } from '../dist/XEntityManager/PostgreSQLValues.js';

const ns = name => pgNamespace('xpell73', name);

// Pause the actual runtime client after checkout, before its transaction snapshot.
async function afterCheckout(f, change, action) {
  const original = Client.prototype.query;
  let hit = false;
  Client.prototype.query = function (sql, ...args) {
    if (!hit && this.user === f.role && typeof sql === 'string' && sql.startsWith('BEGIN ISOLATION')) {
      hit = true;
      return change().then(() => original.call(this, sql, ...args));
    }
    return original.call(this, sql, ...args);
  };
  try { await action(); } finally { Client.prototype.query = original; }
  assert.equal(hit, true);
}

for (const [kind, mutation, error = 'SCHEMA_MISMATCH'] of [
  ['column', table => `ALTER TABLE ${table} ADD COLUMN unexpected text`],
  ['trigger', table => `ALTER TABLE ${table} DISABLE TRIGGER ep_write_guard`],
  ['constraint', table => `ALTER TABLE ${table} ADD CHECK (true)`],
  ['function', (_table, fn) => `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`],
  ['concurrent index', table => `CREATE INDEX CONCURRENTLY extra ON ${table} ((1))`],
  ['inventory', () => "INSERT INTO xpell73.ep_entities VALUES ('extra','other','x','y','other','z','abc')"],
  ['migration', () => "UPDATE xpell73.ep_migrations SET checksum='changed'", 'MIGRATION_MISMATCH'],
  ['table privilege', (table, _, role) => `GRANT TRIGGER ON ${table} TO ${quote(role)}`],
  ['membership', (_table, _, role, owner) => `GRANT ${quote(owner)} TO ${quote(role)}`],
]) test(`warm checkout rejects a second-session change to ${kind} before a write`, async t => {
  const f = await fixture(t), p = f.make(), c = await f.client('owner');
  await p.init();
  for (let i = 0; i < 6; i++) assert.equal(await p.count(), 0);
  const table = ns(f.inventory._layouts[0]._table);
  const fn = (await c.query("SELECT p.proname FROM pg_trigger g JOIN pg_proc p ON p.oid=g.tgfoid WHERE g.tgrelid=to_regclass($1) AND g.tgname='ep_write_guard'", [table])).rows[0].proname;
  await afterCheckout(f, () => (kind === 'membership' ? f.admin : c).query(mutation(table, ns(fn), f.role, f.owner)),
    () => assert.rejects(p.add({ name: 'denied' }), isPGError(error)));
  assert.equal((await c.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
});

test('role admission precedes denied metadata and store identity precedes schema authority', async t => {
  const f = await fixture(t), p = f.make(), c = await f.client('owner'), role = quote(f.role);
  await p.init();
  await c.query(`GRANT TEMP ON DATABASE ${quote(f.db)} TO ${role}; REVOKE SELECT ON xpell73.ep_store FROM ${role}`);
  await assert.rejects(p.count(), isPGError('ROLE'));
  await c.query(`REVOKE TEMP ON DATABASE ${quote(f.db)} FROM ${role}; GRANT SELECT ON xpell73.ep_store TO ${role};
    GRANT CREATE ON SCHEMA xpell73 TO ${role}; UPDATE xpell73.ep_store SET store_id='other'`);
  await assert.rejects(p.count(), isPGError('STORE_IDENTITY'));
  await c.query('UPDATE xpell73.ep_store SET store_id=$1', [f.connection._expected_store_id]);
  await assert.rejects(p.count(), isPGError('ROLE'));
  await c.query(`REVOKE CREATE ON SCHEMA xpell73 FROM ${role}`);
  assert.equal(await p.count(), 0);
});

test('ACL change during checkout lock wait is observed before admission', async t => {
  const f = await fixture(t), p = f.make(), c = await f.client('owner'), grant = await f.client('owner');
  await p.init();
  await c.query('BEGIN; LOCK TABLE xpell73.ep_store IN ACCESS EXCLUSIVE MODE');
  const result = assert.rejects(p.count(), isPGError('ROLE'));
  try {
    await waitFor(t, async () => (await f.admin.query("SELECT FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event_type='Lock'", [f.db, f.role])).rowCount);
    await grant.query(`GRANT CREATE ON SCHEMA xpell73 TO ${quote(f.role)}`);
  } finally { await c.query('ROLLBACK'); }
  await result;
});

test('concurrent reindex exposes a non-ready index, then the warm provider can recover', async t => {
  const f = await fixture(t), p = f.make(), c = await f.client('owner'), blocker = await f.client('owner');
  await p.init();
  const table = ns(f.inventory._layouts[0]._table);
  const index = (await c.query('SELECT indexrelid::regclass::text AS name FROM pg_index WHERE indrelid=to_regclass($1) LIMIT 1', [table])).rows[0].name;
  await blocker.query(`BEGIN; LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`);
  const pending = c.query(`REINDEX INDEX CONCURRENTLY ${index}`);
  try {
    await waitFor(t, async () => (await blocker.query('SELECT FROM pg_index WHERE indrelid=to_regclass($1) AND NOT indisready', [table])).rowCount);
    await assert.rejects(p.add({ name: 'blocked' }), isPGError('SCHEMA_MISMATCH'));
  } finally { await blocker.query('ROLLBACK'); await pending; }
  assert.equal(await p.count(), 0);
});

test('savepoint rollback restores catalog evidence, cancellation discards a blocked checkout', async t => {
  const f = await fixture(t), p = f.make(), blocker = await f.client('owner'), c = await f.client();
  await p.init();
  await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE; SAVEPOINT before_change');
  await c.query('SET LOCAL search_path=pg_catalog');
  await verifyEntitySchema(c, ns, f.inventory._layouts[0]);
  await c.query('ROLLBACK TO before_change');
  await c.query('SET LOCAL search_path=pg_catalog');
  await verifyEntitySchema(c, ns, f.inventory._layouts[0]);
  await c.query('ROLLBACK');
  await blocker.query('BEGIN; LOCK TABLE xpell73.ep_store IN ACCESS EXCLUSIVE MODE');
  const pending = assert.rejects(p.count(), isPGError('TIMEOUT'));
  try {
    await waitFor(t, async () => (await f.admin.query("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event_type='Lock'", [f.db, f.role])).rowCount);
    await pending;
  } finally { await blocker.query('ROLLBACK'); }
  assert.equal(await p.count(), 0);
});

for (const version of [1, 2]) test(`schema v${version} retains fresh inventory and migration ordering`, async t => {
  const f = await fixture(t), config = structuredClone(f.runtimeOptions);
  if (version === 2) await migratePostgreSQLStore({ ...f.maintenance, _from_version: 1, _to_version: 2 });
  config._connections.primary._expected_schema_version = version;
  const p = f.make(f.definitions[0], f.runtime(config)), c = await f.client('owner');
  await p.init();
  const record = await p.add({ name: 'test' });
  assert.deepEqual(await p.get(record._id), record);
  assert.deepEqual((await p.find({ name: 'test' }))._data, [record]);
  await c.query("UPDATE xpell73.ep_migrations SET checksum='wrong'; UPDATE xpell73.ep_entities SET ddl_sha256='wrong'");
  await assert.rejects(p.get(record._id), isPGError('SCHEMA_MISMATCH'));
});

for (const version of [3, 4]) test(`schema v${version} rechecks owned unit and ordinary paths after a grant`, async t => {
  const f = await ownerFixture(t, { version }), bound = await f.bind(), c = await f.client('owner');
  const id = randomUUID(), unit = () => ({ _unit_id: randomUUID(), _records: [
    { _entity: 'effects', _id: id, _expect: null, _create: { _id: id, key: id, amount: 1 } }
  ] });
  const result = await bound.commit(unit());
  assert.equal(result._result._durability_attestation._commit, 'confirmed');
  const record = (await f.command('get', { _entity: 'effects', _id: id }))._result._record;
  assert.deepEqual((await f.command('find', { _entity: 'effects', _filter: { key: id } }))._result._records._data, [record]);
  await c.query(`GRANT UPDATE ON ${ns(version === 4 ? 'ep_restore_admission' : 'ep_fence')} TO ${quote(f.role)}`);
  const fresh = randomUUID();
  const rejected = await bound.commit({ _unit_id: randomUUID(), _records: [
    { _entity: 'effects', _id: fresh, _expect: null, _create: { _id: fresh, key: fresh, amount: 2 } }
  ] });
  assert.equal(rejected._result._code, 'E_ENTITY_POSTGRESQL_ROLE');
  const denied = await f.command('get', { _entity: 'effects', _id: id });
  assert.equal(denied._result._code, 'E_ENTITY_POSTGRESQL_ROLE');
});

test('rollback of private DDL restores the fingerprint on the same session', async t => {
  const { fingerprint } = await import('../dist/XEntityManager/PostgreSQLSchema.js');
  const f = await fixture(t), c = await f.client('owner'), table = f.inventory._layouts[0]._table;
  const read = () => fingerprint(c, 'xpell73', table);
  await c.query('BEGIN; SET LOCAL search_path=pg_catalog');
  const expected = (await c.query('SELECT ddl_sha256 FROM xpell73.ep_entities')).rows[0].ddl_sha256;
  for (let i = 0; i < 7; i++) assert.equal(await read(), expected);
  await c.query(`SAVEPOINT before_ddl; ALTER TABLE ${ns(table)} ADD COLUMN other int`);
  assert.notEqual(await read(), expected);
  await c.query('ROLLBACK TO before_ddl');
  assert.equal(await read(), expected);
  await c.query('ROLLBACK');
});

test('a new checkout observes role flag changes and a concurrent store remains isolated', async t => {
  const a = await fixture(t), b = await fixture(t), left = a.make(), right = b.make();
  await Promise.all([left.init(), right.init()]);
  const _id = randomUUID();
  await Promise.all([left.add({ _id, name: 'left' }), right.add({ _id, name: 'right' })]);
  await a.admin.query(`ALTER ROLE ${quote(a.role)} CREATEDB`);
  try {
    await Promise.all([assert.rejects(left.get(_id), isPGError('ROLE')), right.get(_id).then(r => assert.equal(r.name, 'right'))]);
  } finally { await a.admin.query(`ALTER ROLE ${quote(a.role)} NOCREATEDB`); }
  assert.equal((await left.get(_id)).name, 'left');
});
