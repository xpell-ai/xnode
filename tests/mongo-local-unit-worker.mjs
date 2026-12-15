import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { openFixture } from './mongo-local-unit-fixture.mjs';
const request = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const f = await openFixture({ reopen: request.fixture });
process.send?.({ ready: true });
await new Promise(resolve => process.once('message', resolve));
let bodies = 0, commits = 0;
f.connection.getClient().on('commandStarted', e => {
  if (e.command.startTransaction) bodies++;
  if (e.commandName === 'commitTransaction') {
    commits++;
    if (request.killAt === 'commit') { writeFileSync(request.checkpoint, 'commit-submitted'); process.kill(process.pid, 'SIGKILL'); }
  }
});
f.control.hook = point => {
  if (point === request.killAt) { writeFileSync(request.checkpoint, point); process.kill(process.pid, 'SIGKILL'); }
  if (point !== request.pause) return;
  writeFileSync(request.checkpoint, point);
  const end = Date.now() + 12000;
  while (!existsSync(request.release)) {
    if (Date.now() >= end) throw Error('synthetic worker barrier timed out');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
};
const result = request.crud ? await f.command(request.crud.op, request.crud.params) : await f.bound.commit(request.unit);
if (request.killAt === 'after_result') { writeFileSync(request.checkpoint, JSON.stringify(result)); process.kill(process.pid, 'SIGKILL'); }
process.send?.({ result, bodies, commits, pid: process.pid });
await f.close(false);
