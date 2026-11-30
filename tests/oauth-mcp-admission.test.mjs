import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";

import { OAuthMCPAdmission, OAUTH_MCP_MAX_PENDING } from "../dist/XServer/OAuthMCPAdmission.js";
import { createXAuthOAuthPendingRequest, deleteXAuthOAuthPendingRequest } from "../dist/XAuth/XAuthOAuth.js";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, { protectedRoutes = true, work } = {}) {
  const app = express();
  const admission = protectedRoutes ? new OAuthMCPAdmission("/pulse-mcp") : undefined;
  if (admission) app.use(admission.admit);
  const web = express.json({ limit: "10mb" });
  app.use((req, res, next) => admission?.handles(req) ? next() : web(req, res, next));
  const requests = [];
  const onRequest = async (req, res) => {
    requests.push(req.path);
    await work?.(req);
    res.json({ body: req.body ?? null });
  };
  const guarded = admission?.wrap(onRequest) ?? onRequest;
  app.post(["/oauth/login", "/oauth/token", "/oauth/revoke", "/pulse-mcp"], guarded);
  app.get("/oauth/authorize", guarded);
  app.post("/ordinary", onRequest);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path) => fetch(base + path);
  const post = (path, body, init = {}) => fetch(base + path, { method: "POST", body, ...init });
  return { get, post, requests };
}

test("only exact paths and methods are admitted; protected body sizes and encodings are bounded", async (t) => {
  const { get, post, requests } = await fixture(t);
  for (const path of ["/OAuth/login", "/oauth/login/", "/pulse-mcp/"]) {
    assert.equal((await post(path, new URLSearchParams({ request_id: "synthetic" }))).status, 404);
  }
  assert.equal((await get("/pulse-mcp")).status, 404);
  assert.equal((await post("/oauth/login", new URLSearchParams({ password: "a".repeat(8192) }))).status, 413);
  assert.equal((await post("/pulse-mcp", Buffer.from("x"), {
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
  })).status, 415);
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("fixture=" + "a".repeat(8192)));
      controller.close();
    },
  });
  assert.equal((await post("/oauth/login", chunks, {
    duplex: "half", headers: { "content-type": "application/x-www-form-urlencoded" },
  })).status, 413);
  assert.deepEqual(requests, []);
  const ordinaryBody = { text: "a".repeat(34_000) };
  const ordinary = await post("/ordinary", JSON.stringify(ordinaryBody), { headers: { "content-type": "application/json" } });
  assert.deepEqual(await ordinary.json(), { body: ordinaryBody });
  const login = await post("/oauth/login", new URLSearchParams({ request_id: "synthetic" }));
  assert.deepEqual(await login.json(), { body: { request_id: "synthetic" } });
});

test("bounded login attempts ignore spoofed client headers and leave other routes ready", async (t) => {
  const first = await fixture(t);
  for (let request = 0; request < 12; request++) {
    const response = await first.post("/oauth/login", new URLSearchParams({ request_id: "fixture" }), {
      headers: { "x-forwarded-for": `192.0.2.${request}` },
    });
    assert.equal(response.status, 200);
  }
  const denied = await first.post("/oauth/login", new URLSearchParams({ request_id: "fixture" }));
  assert.equal(denied.status, 429);
  assert.ok(Number(denied.headers.get("retry-after")) > 0);
  assert.deepEqual(await denied.json(), { error: "temporarily_unavailable" });
  assert.equal(first.requests.length, 12);
  assert.equal((await first.post("/ordinary", null)).status, 200);
  const fresh = await fixture(t);
  assert.equal((await fresh.post("/oauth/login", new URLSearchParams({ request_id: "fixture" }))).status, 200);
  const unconfigured = await fixture(t, { protectedRoutes: false });
  assert.equal((await unconfigured.post("/OAuth/login/", new URLSearchParams({ request_id: "fixture" }))).status, 200);
});

test("exchange and revoke share in-flight capacity until work ends even after disconnect", async (t) => {
  const preclosed = new OAuthMCPAdmission("/pulse-mcp").wrap(async () => assert.fail("Closed request reached native work"));
  await preclosed({}, { destroyed: true });
  const entered = deferred();
  const finished = deferred();
  let active = 0;
  const { post, requests } = await fixture(t, {
    work: async () => { if (++active === 2) entered.resolve(); await finished.promise; },
  });
  const controller = new AbortController();
  const first = post("/oauth/token", new URLSearchParams({ code: "fixture" }), { signal: controller.signal });
  const second = post("/oauth/revoke", new URLSearchParams({ token: "fixture" }));
  try {
    await entered.promise;
    controller.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal((await post("/oauth/revoke", new URLSearchParams({ token: "fixture" }))).status, 429);
    assert.equal(requests.length, 2);
  } finally {
    finished.resolve();
  }
  assert.equal((await second).status, 200);
  assert.equal((await post("/oauth/token", new URLSearchParams({ code: "fixture" }))).status, 200);
});

test("full pending state blocks authorize before client metadata work", async (t) => {
  const { get, requests } = await fixture(t);
  const pending = [];
  t.after(() => pending.forEach((id) => deleteXAuthOAuthPendingRequest(id)));
  for (let count = 0; count < OAUTH_MCP_MAX_PENDING; count++) {
    pending.push(createXAuthOAuthPendingRequest({ state: "synthetic" }, OAUTH_MCP_MAX_PENDING).request_id);
  }
  assert.throws(() => createXAuthOAuthPendingRequest({ state: "synthetic" }, OAUTH_MCP_MAX_PENDING),
    { _status: 429 });
  assert.equal((await get("/oauth/authorize")).status, 429);
  assert.deepEqual(requests, []);
  deleteXAuthOAuthPendingRequest(pending.pop());
  assert.equal((await get("/oauth/authorize")).status, 200);
});
