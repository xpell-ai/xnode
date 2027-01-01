import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';

export async function waitFor(predicate, timeout = 10000) {
  const until = Date.now() + timeout;
  while (!await predicate()) { assert.ok(Date.now() < until, 'bounded native fixture wait timed out'); await setTimeout(15); }
}
export async function actor(t, f, request) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mongo171-worker-'));
  const checkpoint = path.join(dir, 'checkpoint'), release = path.join(dir, 'release'), input = path.join(dir, 'request.json');
  writeFileSync(input, JSON.stringify({ ...request, fixture: f.descriptor, checkpoint, release }), { mode: 0o600 });
  const child = fork(new URL('./mongo-local-unit-worker.mjs', import.meta.url), [input], { env: { ...process.env, XNODE_MONGO_ATOMIC_TEST: 'yes' }, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    let error = ''; child.stderr.on('data', b => { error += b; });
    const done = new Promise((resolve, reject) => {
      let response;
      const deadline = globalThis.setTimeout(() => { child.kill('SIGKILL'); reject(Error('native worker timed out')); }, 20000);
      child.on('message', message => { if (message.ready) readyResolve(); else response = message; });
      child.on('exit', (code, signal) => {
        clearTimeout(deadline);
        if (response) resolve(response);
        else if (signal === 'SIGKILL' && request.killAt) resolve({ killed: true, signal });
        else { const failure = Error(`native worker failed (${code}/${signal}): ${error.slice(-1500)}`); readyReject(failure); reject(failure); }
      });
    });
  done.catch(() => {});
  t.after(() => { if (child?.exitCode === null && child?.signalCode === null) child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await ready;
  return { start: () => { child.send('start'); return done; }, checkpoint: () => waitFor(() => existsSync(checkpoint)), release: () => writeFileSync(release, 'continue') };
}
