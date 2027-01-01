import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import WebSocket, { WebSocketServer } from 'ws';
import { Settings, XNode, XWebServer, _x, _xem } from '../dist/index.js';

async function workspace(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'xnode-composition-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

async function loadedWeb(t, settings = {}) {
  const folder = await workspace(t);
  const web = new XWebServer();
  web.onSetup(folder);
  Settings.set('xweb', { ...Settings.get('xweb'), 'listen-host': '127.0.0.1',
    'http-port': 0, 'enable-wormhole': false, ...settings });
  web.load();
  t.after(async () => {
    try { await web.stop(); } catch { /* failure assertions belong to the test */ }
    Settings.close();
  });
  return { web, folder };
}

test('deferred runtime is graph-ready before listen and preserves early and normal route phases', async t => {
  const folder = await workspace(t);
  const systems = path.join(folder, 'systems');
  await mkdir(systems);
  const node = new XNode();
  let graphStarted = false;
  _xem.on('server:started', () => { graphStarted = true; }, { _owner: node });
  t.after(async () => { _xem.removeOwner(node); await node.stop(); });

  let binds = 0;
  const listen = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, 'listen', function (...args) {
    binds++;
    return Reflect.apply(listen, this, args);
  });

  await assert.rejects(node.startWeb(), { _code: 'E_XNODE_WEB_NOT_READY' });
  const boot = node.start({
    _work_folder: folder, _system_xapps_path: systems, _host: '127.0.0.1', _port: 0,
    _defer_web_start: true,
    _pre_routes: [app => {
      app.post('/raw', express.raw({ type: 'application/json', limit: 32, inflate: false }),
        (req, res) => res.send(req.body));
    }],
    _routes: [app => app.post('/parsed', (req, res) => res.json(req.body))],
  });
  await assert.rejects(node._web_server.start(), { _code: 'E_XNODE_WEB_DEFERRED' });
  await boot;
  assert.equal(graphStarted, true);
  assert.equal(_x.isRunning(), true);
  assert.equal(binds, 0);
  assert.equal(node._web_server._web_server, undefined);

  let admissionCalls = 0;
  const options = { _assert_admitted: () => { admissionCalls++; } };
  const starting = node.startWeb(options);
  const duplicate = node.startWeb({ ...options });
  await assert.rejects(node.startWeb(), { _code: 'E_XNODE_WEB_START_CONFLICT' });
  const address = await starting;
  assert.deepEqual(await duplicate, address);
  assert.equal(binds, 1);
  assert.equal(admissionCalls, 2);
  assert.deepEqual(address._http_address, node._web_server._web_server.address());
  assert.equal(address._host, '127.0.0.1');
  assert.ok(address._port > 0);
  assert.throws(() => node._web_server.useRoutes(() => {}, 'pre'), /PRE_ROUTES_ALREADY_LOADED/);

  const root = `http://127.0.0.1:${address._port}`;
  const post = (route, body) => fetch(root + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body,
  });
  const original = '{  "x": 1 }\n';
  assert.equal(await (await post('/raw', original)).text(), original);
  assert.equal(await (await post('/raw', '{')).text(), '{');
  assert.equal((await post('/raw', 'x'.repeat(33))).status, 413);
  assert.equal((await post('/parsed', '{')).status, 400);
  assert.deepEqual(await (await post('/parsed', original)).json(), { x: 1 });
  assert.equal((await fetch(root + '/wh/v2/hello')).status, 200);
  const ws = new WebSocket(root.replace('http:', 'ws:') + '/wh/v2');
  const message = once(ws, 'message');
  assert.equal(JSON.parse((await message)[0])._kind, 'HELLO');

  const closed = once(ws, 'close');
  await node.stop();
  await closed;
  assert.equal(node._web_server._web_server.listening, false);
  await assert.rejects(node.startWeb(), { _code: 'E_XNODE_WEB_NOT_READY' });
});

test('the owned custom dispatcher sees admission and closes with its borrowed listener', async t => {
  const { web } = await loadedWeb(t);
  let closeCount = 0;
  web.useRoutes(app => app.get('/stream', (_req, res) => res.write('open')));
  await web.start({ _upgrades: [({ server, isAccepting, own }) => {
    assert.equal(server.listening, false);
    assert.equal(isAccepting(), false);
    const gateway = new WebSocketServer({ noServer: true });
    own({ close() {
      closeCount++;
      return new Promise((resolve, reject) => gateway.close(error => error ? reject(error) : resolve()));
    } });
    server.on('upgrade', (request, socket, head) => {
      assert.equal(isAccepting(), true);
      if (request.headers.origin !== 'https://fixture.example.invalid') { socket.destroy(); return; }
      gateway.handleUpgrade(request, socket, head, ws => ws.send('ready'));
    });
  }] });
  const url = `ws://127.0.0.1:${web._web_server.address().port}`;
  const streaming = await fetch(url.replace('ws:', 'http:') + '/stream');
  const reader = streaming.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'open');
  const ws = new WebSocket(url, { origin: 'https://fixture.example.invalid' });
  assert.equal((await once(ws, 'message'))[0].toString(), 'ready');
  assert.equal((await once(new WebSocket(url), 'error'))[0].code, 'ECONNRESET');
  const closed = once(ws, 'close');
  const stop = web.stop();
  assert.equal(web.stop(), stop);
  await stop;
  await closed;
  await assert.rejects(reader.read());
  assert.equal(closeCount, 1);
  assert.equal(web._web_server.listenerCount('upgrade'), 0);
});

test('competing custom dispatchers fail before bind and release registered resources', async t => {
  const { web } = await loadedWeb(t);
  let closed = 0;
  await assert.rejects(web.start({ _upgrades: [({ server, own }) => {
    own({ close: () => { closed++; } });
    server.on('upgrade', () => {});
    server.on('upgrade', () => {});
  }] }), /E_XWEB_UPGRADE_DISPATCHER_CONFLICT/);
  assert.equal(web._web_server.address(), null);
  await web.stop();
  assert.equal(closed, 1);
});

test('native and application dispatchers cannot share one deferred listener', async t => {
  const { web } = await loadedWeb(t, { 'enable-wormhole': true });
  await assert.rejects(web.start({ _upgrades: [({ server }) => {
    server.on('upgrade', () => {});
  }] }), /E_XWEB_UPGRADE_DISPATCHER_CONFLICT/);
  assert.equal(web._web_server.listening, false);
  assert.equal(web._web_server.listenerCount('upgrade'), 0);
});

test('an asynchronous admission hook is rejected before opening any listener', async t => {
  const { web } = await loadedWeb(t);
  await assert.rejects(web.start({ _assert_admitted: async () => {} }), /must be synchronous/);
  assert.equal(web._web_server.listening, false);
});

test('post-bind admission failure and concurrent stop share cleanup and retain both causes', async t => {
  const { web } = await loadedWeb(t);
  const primary = new Error('owner admission withdrawn');
  const cleanup = new Error('fixture close failed');
  let stop, remaining = 0;
  await assert.rejects(web.start({
    _upgrades: [({ server, own }) => {
      server.on('upgrade', () => {});
      own({ close() { throw cleanup; } });
      own({ close() { remaining++; } });
    }],
    _assert_admitted() {
      if (!web._web_server.listening) return;
      stop = web.stop();
      void stop.catch(() => {});
      throw primary;
    },
  }), error => {
    assert.equal(error.errors[0], primary);
    assert.deepEqual(error.errors[1].errors, [cleanup]);
    return true;
  });
  await assert.rejects(stop, error => error.errors[0] === cleanup);
  assert.equal(remaining, 1);
  assert.equal(web._web_server.listening, false);
});

async function tlsFiles(t, port) {
  const folder = await workspace(t);
  const key = path.join(folder, 'key.pem');
  const cert = path.join(folder, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });

  return { 'https-port': port, 'ssl-pk-file': key, 'ssl-cert-file': cert, 'ssl-chain-file': cert };
}

test('deferred TLS gates traffic during bind and preserves native redirect and upgrade selection', async t => {
  const tls = await tlsFiles(t, 0);
  const { web } = await loadedWeb(t, { 'enable-ssl': true, 'enable-wormhole': true, 'ssl-settings': tls });
  let release, entered;
  const beforeSecureBind = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const listen = https.Server.prototype.listen;
  t.mock.method(https.Server.prototype, 'listen', function (...args) {
    entered();
    void gate.then(() => Reflect.apply(listen, this, args));
    return this;
  });

  const starting = web.start({});
  await beforeSecureBind;
  const plain = `http://127.0.0.1:${web._web_server.address().port}`;
  try {
    assert.equal((await fetch(plain + '/wh/v2/hello')).status, 503);
  } finally {
    release();
    await starting;
  }
  const redirect = await fetch(plain + '/wh/v2/hello', { redirect: 'manual' });
  assert.equal(redirect.status, 301);
  assert.equal(redirect.headers.get('location'), plain.replace('http:', 'https:') + '/wh/v2/hello');
  assert.equal(web._web_server.listenerCount('upgrade'), 0);
  const ws = new WebSocket(`wss://127.0.0.1:${web._secured_web_server.address().port}/wh/v2`,
    { ca: await readFile(tls['ssl-cert-file']) });
  const message = once(ws, 'message');
  assert.equal(JSON.parse((await message)[0])._kind, 'HELLO');
  const closed = once(ws, 'close');
  await web.stop();
  await closed;
});

test('failure of the deferred HTTPS bind closes both listeners and the owned dispatcher', async t => {
  const unrelated = http.createServer();
  unrelated.listen(0, '127.0.0.1');
  await once(unrelated, 'listening');
  t.after(() => new Promise(resolve => unrelated.close(resolve)));
  const { web } = await loadedWeb(t, { 'enable-ssl': true,
    'ssl-settings': await tlsFiles(t, unrelated.address().port) });
  let closed = 0;
  await assert.rejects(web.start({ _upgrades: [({ server, own }) => {
    assert.ok(server instanceof https.Server);
    assert.equal(server.listening, false);
    server.on('upgrade', () => {});
    own({ close: () => { closed++; } });
  }] }), { code: 'EADDRINUSE' });
  assert.equal(web._web_server.listening, false);
  assert.equal(web._secured_web_server.listening, false);
  assert.equal(unrelated.listening, true);
  await web.stop();
  assert.equal(closed, 1);
});
