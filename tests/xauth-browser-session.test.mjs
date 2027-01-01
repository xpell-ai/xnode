import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import WebSocket from "ws";

import { Settings, WHWSClient, XAuthModule, XWebServer, _x, sign_jwt, verify_jwt } from "../dist/index.js";
import { XAUTH_DEV_USER_ID } from "../dist/XAuth/XAuthUtils.js";
import { makeEnvelope } from "../dist/Wormholes/wh.codec.js";

const login_params = { email: "session-test@example.invalid", password: "fixture-password" };
const protected_call = { _module: "server-xvm", _op: "set-default-app", _params: {} };
const guest_call = { _module: "server-xvm", _op: "get-app", _params: {} };
const unauthorized = { _code: "E_WH_UNAUTHORIZED" };

async function fixture(t) {
  const test_env = {
    XAUTH_DEV_EMAIL: login_params.email,
    XAUTH_DEV_PASSWORD: login_params.password,
    XAUTH_JWT_SECRET: "synthetic-session-fixture-secret-key",
    XAUTH_JWT_ISSUER: "synthetic-session-fixture",
    XAUTH_JWT_EXPIRES_IN: "1h",
    SUPER_USER_KEY: "synthetic-service-credential",
  };
  const previous_env = Object.fromEntries(Object.keys(test_env).map(key => [key, process.env[key]]));
  Object.assign(process.env, test_env);
  const folder = await mkdtemp(path.join(tmpdir(), "xnode-native-session-"));
  const web = new XWebServer();
  const modules = _x._modules;
  const previous_auth = modules.xauth;
  const previous_xvm = modules["server-xvm"];
  const admitted = [];
  modules.xauth = new XAuthModule();
  modules["server-xvm"] = {
    async execute(cmd) {
      const principal = cmd._ctx._auth;
      admitted.push({ op: cmd._op, user: principal._user_id });
      return { _user_id: principal._user_id, _authenticated: principal._authenticated };
    },
  };
  const clients = new Set();
  t.after(async () => {
    for (const client of clients) client instanceof WebSocket ? client.terminate() : client.close();
    try {
      await web.stop();
    } finally {
      Settings.close();
      await rm(folder, { recursive: true, force: true });
      for (const [key, value] of Object.entries(previous_env)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (previous_auth) modules.xauth = previous_auth;
      else delete modules.xauth;
      if (previous_xvm) modules["server-xvm"] = previous_xvm;
      else delete modules["server-xvm"];
    }
  });

  web.onSetup(folder);
  Settings.set("xweb", { ...Settings.get("xweb"), "listen-host": "127.0.0.1",
    "http-port": 0, "enable-wormhole": true });
  web.load();
  await web.start();
  const server = web._web_server;
  if (!server.listening) await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin.replace("http:", "ws:") + "/wh/v2";
  const headers = (token, cookie) => !token ? {} : cookie
    ? { cookie: `xauth_session=${encodeURIComponent(token)}` }
    : { authorization: `Bearer ${token}` };
  const post = (route, body, token, cookie) => fetch(origin + route, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers(token, cookie) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  async function login() {
    const response = await post("/xauth/login", login_params);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body._authenticated, true);
    const cookie = response.headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/i);
    const token = decodeURIComponent(/^xauth_session=([^;]+)/.exec(cookie)[1]);
    assert.equal(JSON.stringify(body).includes(token), false);
    return token;
  }
  async function logout(token, cookie = true) {
    const response = await post("/xauth/logout", {}, token, cookie);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie"), /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    assert.deepEqual(await response.json(), { _ok: true });
  }
  async function rest(token, cmd = protected_call, cookie = true) {
    const response = await post("/wh/v2/call", makeEnvelope("REQ", structuredClone(cmd)), token, cookie);
    assert.equal(response.status, 200);
    return (await response.json())._payload;
  }
  function sdk() {
    const client = new WHWSClient({ _url: url, _connect_timeout_ms: 3000, _call_timeout_ms: 3000, _log: false });
    clients.add(client);
    return client;
  }
  async function socket(token) {
    const client = new WebSocket(url, { headers: headers(token, true) });
    clients.add(client);
    const hello = await once(client, "message", { signal: AbortSignal.timeout(3000) });
    assert.equal(JSON.parse(hello[0])._kind, "HELLO");
    return async (cmd = protected_call, request_token) => {
      const env = makeEnvelope("REQ", structuredClone(cmd), { _token: request_token });
      const reply = new Promise((resolve, reject) => {
        const signal = AbortSignal.timeout(4000);
        const onTimeout = () => { client.off("message", onMessage); reject(signal.reason); };
        const onMessage = data => {
          const message = JSON.parse(data);
          if (message._rid !== env._id) return;
          client.off("message", onMessage);
          signal.removeEventListener("abort", onTimeout);
          resolve(message._payload);
        };
        signal.addEventListener("abort", onTimeout, { once: true });
        client.on("message", onMessage);
      });
      client.send(JSON.stringify(env));
      return reply;
    };
  }

  return { web, admitted, test_env, login, logout, rest, sdk, socket };
}

function assertDenied(result) {
  assert.equal(result._ok, false);
  assert.equal(result._result._code, unauthorized._code);
}

test("native logout invalidates one browser session across native transports", async t => {
  const { web, login, logout, rest, sdk, socket, admitted } = await fixture(t);
  const first = await login();
  const second = await login();
  assert.notEqual(first, second);
  assert.notEqual(verify_jwt(first).jti, verify_jwt(second).jti);
  assert.equal(verify_jwt(first)._user_id, XAUTH_DEV_USER_ID);

  const cookie_call = await socket(first);
  const client = sdk();
  assert.equal((await client.auth({ _token: first }))._ok, true);
  assert.equal((await client.call(protected_call))._result._user_id, XAUTH_DEV_USER_ID);
  assert.equal((await rest(first))._ok, true);
  assert.equal((await cookie_call())._ok, true);
  assert.equal((await rest(second))._ok, true);

  await logout(first);
  await logout(first);
  const count = admitted.length;
  assertDenied(await rest(first));
  assertDenied(await cookie_call());
  assertDenied(await (await socket(first))());
  await assert.rejects(client.call(protected_call), unauthorized);
  assertDenied(await sdk().auth({ _token: first }));
  assert.equal(web.resolveAdminCookieAuth({ headers: { cookie: `xauth_session=${first}` } })._authenticated, false);
  assert.equal(admitted.length, count);

  assert.equal((await rest(first, guest_call))._result._authenticated, false);
  assert.equal((await cookie_call(guest_call))._result._authenticated, false);
  assert.equal((await rest(second))._result._authenticated, true);
  await logout(second, false);
  assertDenied(await rest(second));
});

test("verified credentials expire on an open native socket and every new request", async t => {
  const { login, rest, sdk, socket, admitted } = await fixture(t);
  const start = Date.now();
  const now = t.mock.method(Date, "now", () => start);
  const session = await login();
  const service = sign_jwt({
    _user_id: "test-service", _account_id: "services", _clearance_level: 100, _auth_type: "jwt",
  });
  const cookie_call = await socket(session);
  const sdk_session = sdk();
  const sdk_service = sdk();
  assert.equal((await sdk_session.auth({ _token: session }))._ok, true);
  assert.equal((await sdk_service.auth({ _token: service }))._ok, true);
  assert.equal((await sdk_session.call(protected_call))._ok, true);
  assert.equal((await sdk_service.call(protected_call))._ok, true);
  assert.equal((await cookie_call())._ok, true);
  assert.equal((await rest(session))._ok, true);

  const expires_at = verify_jwt(session).exp;
  assert.equal(verify_jwt(service).exp, expires_at);
  now.mock.mockImplementation(() => expires_at * 1000);
  const count = admitted.length;
  assertDenied(await rest(session));
  assertDenied(await cookie_call());
  assertDenied(await (await socket(session))());
  await assert.rejects(sdk_session.call(protected_call), unauthorized);
  await assert.rejects(sdk_service.call(protected_call), unauthorized);
  assertDenied(await sdk().auth({ _token: session }));
  assert.equal(admitted.length, count);

});

test("native request authorization is checked again before delayed dispatch", async t => {
  const { web, login, logout, socket, admitted } = await fixture(t);
  const first = await login();
  const second = await login();
  const call = await socket();
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const original = web.authorizeWormholesReq.bind(web);
  t.mock.method(web, "authorizeWormholesReq", async (cmd, ctx) => {
    original(cmd, ctx);
    if (cmd._params.fixture_wait === true) {
      entered.resolve();
      await gate.promise;
    }
  });

  const pending = call({ ...protected_call, _params: { fixture_wait: true } }, first);
  try {
    await entered.promise;
    await logout(first);
    assert.equal((await call(protected_call, second))._result._user_id, XAUTH_DEV_USER_ID);
  } finally {
    gate.resolve();
  }
  assertDenied(await pending);
  assert.equal(admitted.length, 1);
  assert.equal((await call())._ok, true);
});

test("native logout preserves independent service auth and rejects invalid credentials", async t => {
  const { login, logout, rest, sdk, test_env } = await fixture(t);
  const session = await login();
  const service = sign_jwt({
    _user_id: "independent-service", _account_id: "services", _auth_type: "jwt", _clearance_level: 100,
    _token_purpose: "session", _audience: "browser", jti: "independent-service-id",
  });
  const client = sdk();
  assert.equal((await client.auth({ _token: service }))._ok, true);
  await logout(session);
  await logout(service, false);
  await logout("invalid", false);
  assert.equal((await client.call(protected_call))._result._user_id, "independent-service");
  assert.equal((await rest(service, protected_call, false))._ok, true);
  assert.equal((await rest(test_env.SUPER_USER_KEY, protected_call, false))._ok, true);

  const [header, payload, signature] = service.split(".");
  const changed = (signature[0] === "a" ? "b" : "a") + signature.slice(1);
  for (const token of [undefined, "invalid", [header, payload, changed].join(".")]) {
    assertDenied(await rest(token));
  }
  const api_key = await _x.execute({
    _module: "xauth", _op: "create-api-key", _params: { _prefix: "fixture", _env: "test" },
  });
  const key_auth = await _x.execute({ _module: "xauth", _op: "authorize-req", _params: { _token: api_key._api_key } });
  assert.deepEqual(key_auth, {
    _authenticated: false, _auth_type: "api_key", _requires_project_verifier: true,
  });
});

test("native browser authorization is process-local while independent JWTs survive", async t => {
  const { login, test_env } = await fixture(t);
  const session = await login();
  const service = sign_jwt({
    _user_id: "independent-service", _account_id: "services", _auth_type: "jwt", _clearance_level: 100,
  });
  assert.equal(verify_jwt(session)._user_id, XAUTH_DEV_USER_ID);

  const child = execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import { readFileSync } from "node:fs";
    import { verify_jwt } from "./dist/index.js";
    const { session, service } = JSON.parse(readFileSync(0, "utf8"));
    let browser;
    try { verify_jwt(session); browser = "authenticated"; }
    catch (error) { browser = error._code; }
    process.stdout.write(JSON.stringify({ browser, service: verify_jwt(service)._user_id }));
  `], {
    cwd: new URL("..", import.meta.url),
    env: test_env,
    input: JSON.stringify({ session, service }),
    timeout: 5000,
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(child.trim().split("\n").at(-1)), {
    browser: "E_XAUTH_INVALID_TOKEN", service: "independent-service",
  });
});

test("native HTTP login manages a host login JWT while preserving its identity and expiry", async t => {
  const { login, logout, rest, sdk } = await fixture(t);
  const module = _x.getModule("xauth");
  const token = sign_jwt({
    _user_id: "host-owner", _account_id: "host-account", _clearance_level: 100, _auth_type: "jwt",
  });
  const claims = verify_jwt(token);
  t.mock.method(module, "_login", async () => ({
    _ok: true, _authenticated: true, _token: token, _session: { _expires_at: claims.exp },
  }));
  const authorize = module._authorize_req.bind(module);
  t.mock.method(module, "_authorize_req", async cmd => ({ ...await authorize(cmd) }));
  const cookie = await login();
  const managed = verify_jwt(cookie);
  assert.notEqual(token, cookie);
  assert.equal(managed._user_id, claims._user_id);
  assert.equal(managed._account_id, claims._account_id);
  assert.equal(managed.exp, claims.exp);
  const client = sdk();
  assert.equal((await client.auth({ _token: cookie }))._result._user_id, claims._user_id);
  await logout(cookie);
  assertDenied(await rest(cookie));
  await assert.rejects(client.call(protected_call), unauthorized);
  assert.equal(verify_jwt(token)._user_id, claims._user_id);
});
