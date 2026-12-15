import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { nativeEnabled, unitFixture, unit } from './mongo-local-unit-fixture.mjs';
import { actor } from './mongo-local-unit-process.mjs';
const native = (name, fn) => test(name, { skip: !nativeEnabled }, fn);

native('independent processes compete on full expected records with one winner and no replay', async t => {
  const f = await unitFixture(t), a = f.create('effects'); assert.equal((await f.bound.commit(unit(a)))._ok, true);
  const row = await f.read('effects', a._id), make = () => unit({ _entity: 'effects', _id: a._id, _expect: row, _update: { amount: 2 } }, f.create('receipts'));
  const x = await actor(t, f, { unit: make(), pause: 'after_guards' }), y = await actor(t, f, { unit: make() });
  const px = x.start(); await x.checkpoint(); const ry = await y.start();
  x.release(); const rx = await px;
  assert.equal(rx.result._ok, true, JSON.stringify(rx)); assert.equal(ry.result._ok, false);
  assert.notEqual(rx.pid, ry.pid); assert.equal(rx.bodies, 1); assert.equal(ry.bodies, 1); assert.equal(ry.commits, 0);
  assert.equal(await f.count('receipts'), 1); assert.equal((await f.read('effects', a._id)).amount, 2);
});

native('expected-absence cycle cannot produce two successful disjoint writes', async t => {
  const f = await unitFixture(t), a = randomUUID(), b = randomUUID();
  const ua = unit({ _entity: 'effects', _id: a, _expect: null }, f.create('effects', b));
  const ub = unit({ _entity: 'effects', _id: b, _expect: null }, f.create('effects', a));
  const x = await actor(t, f, { unit: ua, pause: 'after_guards' }), y = await actor(t, f, { unit: ub });
  const px = x.start(); await x.checkpoint(); const ry = await y.start(); x.release(); const rx = await px;
  assert.equal(rx.result._ok, true); assert.equal(ry.result._ok, false); assert.equal(await f.count('effects'), 1);
});

native('present-guard write skew and ordinary CRUD use the same persisted barrier', async t => {
  const f = await unitFixture(t), a = f.create('effects'), b = f.create('effects');
  assert.equal((await f.bound.commit(unit(a, b)))._ok, true);
  const ar = await f.read('effects', a._id), br = await f.read('effects', b._id);
  const ua = unit({ _entity: 'effects', _id: a._id, _expect: ar }, { _entity: 'effects', _id: b._id, _expect: br, _update: { amount: 2 } });
  const x = await actor(t, f, { unit: ua, pause: 'after_guards' });
  const y = await actor(t, f, { crud: { op: 'update', params: { _entity: 'effects', _filter: { _id: a._id }, _updates: { amount: 3 } } } });
  const z = await actor(t, f, { crud: { op: 'delete', params: { _entity: 'effects', _filter: { _id: a._id } } } });
  const px = x.start(); await x.checkpoint();
  const ry = await y.start(); assert.equal(ry.result._ok, false); assert.equal(ry.commits, 0);
  const rz = await z.start(); assert.equal(rz.result._ok, false); assert.equal(rz.bodies, 1); assert.equal(rz.commits, 0);
  x.release(); assert.equal((await px).result._ok, true); assert.equal((await f.read('effects', a._id)).amount, 1);
});

native('guard-only unit protects absence against ordinary creates and deletes', async t => {
  const f = await unitFixture(t), absent = randomUUID();
  const x = await actor(t, f, { unit: unit({ _entity: 'effects', _id: absent, _expect: null }), pause: 'after_guards' });
  const y = await actor(t, f, { crud: { op: 'add', params: { _entity: 'effects', _data: { _id: absent, key: absent } } } });
  const px = x.start(); await x.checkpoint();
  const ry = await y.start(); assert.equal(ry.result._ok, false); x.release(); assert.equal((await px).result._ok, true);
  assert.equal(await f.read('effects', absent), null);
});

native('independent scope anchors in the same database allow concurrent progress', async t => {
  const scope = { _app_id: `mongo171-other-${randomUUID()}`, _env: 'test' };
  const f = await unitFixture(t, { additionalScopes: [scope] });
  const command = (op, params) => f.command(op, { ...scope, ...params });
  for (const d of f.descriptor.definitions) assert.equal((await command('register', { _entity: d }))._ok, true);
  t.after(async () => { for (const d of f.descriptor.definitions) await command('unregister', { _entity: d._id }); });
  const other = await f.manager.bindLocalUnit({ ...f.options, ...scope });
  const x = await actor(t, f, { unit: unit(f.create('effects')), pause: 'after_guards' });
  const px = x.start(); await x.checkpoint();
  assert.equal((await other.commit(unit(f.create('effects'))))._ok, true); x.release(); assert.equal((await px).result._ok, true);
});
