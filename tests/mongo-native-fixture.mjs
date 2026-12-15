// Explicit operator utility for Issue #171's disposable local native qualification.
// Never invoked by runtime bootstrap or by an ordinary test import.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import mongoose from 'mongoose';

const image = 'docker.io/library/mongo@sha256:a41c17abd625b1417858c7c316906cf295f219a8d2fa19340b96be04b3233908';
const fixtures = ['xnode-mongo171-qualification', 'xnode-mongo171-standalone'];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 });
function inspect(name) { try { return JSON.parse(docker('inspect', name))[0]; } catch { return undefined; } }
function verify(info, name) {
  assert.equal(info.Config.Labels['xpell.task'], 'aime-operations-171');
  assert.equal(info.Image, image.split('@')[1]);
  assert.ok(info.Mounts.some(m => m.Type === 'volume' && m.Name === name && m.Destination === '/data/db'));
}
const mode = process.argv[2];
assert.ok(['start', 'stop'].includes(mode), 'Use start or stop explicitly');
if (mode === 'stop') {
  for (const name of fixtures) { const info = inspect(name); if (info) { verify(info, name); if (info.State.Running) docker('stop', '--time', '10', name); } }
  console.log('Stopped only task-owned fixtures; disk volumes retained.');
} else {
  docker('image', 'inspect', image); // Require the already qualified local image; never pull.
  for (const [i, name] of fixtures.entries()) {
    const existing = inspect(name);
    if (existing) { verify(existing, name); if (!existing.State.Running) docker('start', name); continue; }
    assert.equal(inspect(name + '_volume'), undefined);
    try { docker('volume', 'inspect', name); throw Error('Refuse an existing unattached volume'); }
    catch (error) { if (error.message === 'Refuse an existing unattached volume') throw error; }
    docker('volume', 'create', '--label', 'xpell.task=aime-operations-171', name);
    const args = ['run', '-d', '--name', name, '--label', 'xpell.task=aime-operations-171', '--restart=no',
      '--memory=' + (i === 0 ? '3g' : '768m'), '--cpus=' + (i === 0 ? '2' : '1'),
      '--mount', `type=volume,src=${name},dst=/data/db`];
    if (i === 0) docker(...args, '-p', '127.0.0.1:27171:27171', '-p', '127.0.0.1:27172:27172', '-p', '127.0.0.1:27173:27173',
      '--entrypoint', 'bash', image, '-c', 'mkdir -p /data/db/n1 /data/db/n2 /data/db/n3; mongod --replSet xnode171 --port 27171 --bind_ip_all --dbpath /data/db/n1 --wiredTigerCacheSizeGB 0.25 --logpath /data/db/n1.log & mongod --replSet xnode171 --port 27172 --bind_ip_all --dbpath /data/db/n2 --wiredTigerCacheSizeGB 0.25 --logpath /data/db/n2.log & mongod --replSet xnode171 --port 27173 --bind_ip_all --dbpath /data/db/n3 --wiredTigerCacheSizeGB 0.25 --logpath /data/db/n3.log & wait');
    else docker(...args, '-p', '127.0.0.1:27174:27017', image, '--wiredTigerCacheSizeGB', '0.25');
  }
  const c = await mongoose.createConnection('mongodb://127.0.0.1:27171/admin?directConnection=true', { serverSelectionTimeoutMS: 30000 }).asPromise();
  try {
    try { await c.db.admin().command({ replSetInitiate: { _id: 'xnode171', members: [
      { _id: 0, host: 'localhost:27171', priority: 2 }, { _id: 1, host: 'localhost:27172' }, { _id: 2, host: 'localhost:27173' }
    ] } }); } catch (error) { if (error.code !== 23) throw error; }
    const config = (await c.db.admin().command({ replSetGetConfig: 1 })).config;
    assert.equal(config._id, 'xnode171'); assert.deepEqual(config.members.map(m => m.host).sort(), ['localhost:27171', 'localhost:27172', 'localhost:27173']);
  } finally { await c.close(); }
  for (const [uri, collection, key, fields] of [
    ['mongodb://localhost:27171,localhost:27172,localhost:27173/xnode171_qualification?replicaSet=xnode171', '__fixture', { _id: 'aime-operations-171' }, { _synthetic: true }],
    ['mongodb://127.0.0.1:27174/xnode171_standalone?directConnection=true', '__stage1_run', { base: 'd128af11e44c4d96a65d727eb59b884ef45866b9' }, { task: 'aime-operations-171' }]
  ]) {
    const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 30000 }).asPromise();
    try { await connection.db.collection(collection).updateOne(key, { $set: fields }, { upsert: true, writeConcern: { w: 'majority', j: true } }); }
    finally { await connection.close(); }
  }
  console.log('Verified task-owned disk-backed replica-set and standalone fixtures.');
}
