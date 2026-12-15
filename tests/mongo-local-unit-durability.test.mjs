import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { nativeEnabled, unitFixture, unit, errorCode } from './mongo-local-unit-fixture.mjs';
import { actor, waitFor } from './mongo-local-unit-process.mjs';
import { commitProxy } from './mongo-local-unit-proxy.mjs';
const native = (name, fn) => test(name, { skip: !nativeEnabled }, fn);

async function restartOwnedFixture(f) {
  const info = JSON.parse(execFileSync('docker', ['inspect', 'xnode-mongo171-qualification'], { encoding: 'utf8' }))[0];
  assert.equal(info.Config.Labels['xpell.task'], 'aime-operations-171');
  assert.ok(info.Mounts.some(m => m.Type === 'volume' && m.Name === 'xnode-mongo171-qualification' && m.Destination === '/data/db'));
  execFileSync('docker', ['restart', '--time', '0', 'xnode-mongo171-qualification'], { timeout: 30000 });
  await waitFor(async () => { try { return (await f.native.admin().command({ hello: 1 })).isWritablePrimary && f.connection.readyState === 1; } catch { return false; } }, 45000);
}

function pauseOwnedMember(host) {
  assert.match(host, /^localhost:2717[123]$/);
  const info = JSON.parse(execFileSync('docker', ['inspect', 'xnode-mongo171-qualification'], { encoding: 'utf8' }))[0];
  assert.equal(info.Config.Labels['xpell.task'], 'aime-operations-171');
  const processes = execFileSync('docker', ['exec', 'xnode-mongo171-qualification', 'ps', '-eo', 'pid,args'], { encoding: 'utf8' });
  const match = processes.split('\n').map(line => line.match(/^\s*(\d+)\s+mongod --replSet xnode171 --port (2717[123])\b/))
    .find(m => m?.[2] === host.split(':')[1]);
  assert.ok(match, 'Exact task-owned member process must exist');
  execFileSync('docker', ['exec', 'xnode-mongo171-qualification', 'bash', '-c', 'kill -STOP "$1"', 'bash', match[1]]);
  const status = execFileSync('docker', ['exec', 'xnode-mongo171-qualification', 'cat', `/proc/${match[1]}/status`], { encoding: 'utf8' });
  assert.match(status, /^State:\s+T/m, 'Member must be actually paused, not merely refusing probes');
}

for (const point of ['after_write_1', 'before_commit', 'after_result']) native(`actual worker SIGKILL at ${point} and replica-set restart preserve all-or-none effects`, async t => {
  const f = await unitFixture(t), u = unit(f.create('effects'), f.create('receipts'));
  const worker = await actor(t, f, { unit: u, killAt: point }); const result = worker.start(); await worker.checkpoint();
  assert.equal((await result).killed, true);
  await restartOwnedFixture(f);
  const rows = await Promise.all(u._records.map(op => f.read(op._entity, op._id)));
  assert.equal(rows.filter(Boolean).length, point === 'after_result' ? 2 : 0);
  if (point === 'after_result') assert.equal(rows[0].amount, 1);
});

for (const mode of ['before-server', 'after-server', 'write-concern-error']) native(`actual COMMIT wire loss ${mode} stays uncertain with one body and no commit retry`, async t => {
  const f = await unitFixture(t), primary = (await f.native.admin().command({ hello: 1 })).primary;
  const proxy = await commitProxy(t, primary, mode);
  const u = unit(f.create('effects'), f.create('receipts'));
  const worker = await actor(t, { ...f, descriptor: { ...f.descriptor, uri: proxy.uri } }, { unit: u });
  proxy.arm(); const outcome = await worker.start(), r = outcome.result;
  assert.equal(errorCode(r), 'E_ENTITY_MONGO_WRITE_UNCERTAIN', JSON.stringify(r));
  assert.equal(r._result._durability_attestation, undefined); assert.equal(outcome.bodies, 1); assert.equal(outcome.commits, 1);
  assert.deepEqual(proxy.stats(), { commits: 1, replies: mode === 'before-server' ? 0 : 1 });
  const rows = await Promise.all(u._records.map(op => f.read(op._entity, op._id)));
  assert.equal(rows.filter(Boolean).length, mode === 'before-server' ? 0 : 2);
  // Clear the deliberately disconnected precommit transaction using only this owned fixture.
  if (mode === 'before-server') await restartOwnedFixture(f);
});

native('majority-journaled confirmed effects survive primary election and allow a fresh explicit unit', async t => {
  const f = await unitFixture(t), u = unit(f.create('effects'), f.create('receipts'));
  assert.equal((await f.bound.commit(u))._ok, true); const before = (await f.native.admin().command({ hello: 1 })).primary;
  pauseOwnedMember(before);
  try {
    await waitFor(async () => { try { const h = await f.native.admin().command({ hello: 1 }); return h.isWritablePrimary && h.primary !== before; } catch { return false; } }, 45000);
    for (const op of u._records) assert.equal((await f.read(op._entity, op._id)).amount, 1);
    assert.equal((await f.bound.commit(unit(f.create('effects'))))._ok, true);
  } finally { await restartOwnedFixture(f); }
});

native('loss of replica-set majority cannot produce a confirmed receipt or body replay', async t => {
  const f = await unitFixture(t), seed = unit(f.create('effects'), f.create('receipts'));
  assert.equal((await f.bound.commit(seed))._ok, true);
  const hello = await f.native.admin().command({ hello: 1 }), members = hello.hosts.filter(host => host !== hello.primary);
  assert.equal(members.length, 2);
  let bodies = 0; f.connection.getClient().on('commandStarted', e => { if (e.command.startTransaction) bodies++; });
  try {
    for (const host of members) {
      // A shutdown's quiesce period can reject new probes while still replicating.
      // Freeze the exact owned mongod process and verify its OS state instead.
      pauseOwnedMember(host);
    }
    const r = await f.bound.commit(unit(f.create('effects'), f.create('receipts')));
    assert.equal(r._ok, false); assert.equal(r._result._durability_attestation, undefined); assert.ok(bodies <= 1);
  } finally { await restartOwnedFixture(f); }
  for (const op of seed._records) assert.equal((await f.read(op._entity, op._id)).amount, 1);
  assert.equal(await f.count('effects'), await f.count('receipts'));
});
