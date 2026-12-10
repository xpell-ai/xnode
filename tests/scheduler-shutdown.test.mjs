import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { XNode, _x } from '../dist/index.js';

test('a throwing scheduler cancel reports the error after owned shutdown', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'xnode-cancel-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const apps = join(temp, 'apps');
  await mkdir(apps);
  const node = new XNode();
  const failure = new Error('fixture cancellation failure');
  let cancellations = 0;
  const scheduler = Object.assign(() => {}, { _cancel: () => { cancellations++; throw failure; } });
  await node.start({ _schedule_frame: scheduler, _system_xapps_path: apps,
    _work_folder: join(temp, 'work'), _host: '127.0.0.1', _port: 0,
    _web_settings: { 'enable-ssl': false, 'enable-wormhole': false },
  });
  const server = node._web_server._web_server;
  assert.ok(server.listening);
  const stopped = node.stop();
  assert.equal(_x.isRunning(), false);
  assert.equal(node.stop(), stopped);
  await assert.rejects(stopped, error => error === failure);
  assert.equal(server.listening, false);
  assert.equal(cancellations, 1);
});
