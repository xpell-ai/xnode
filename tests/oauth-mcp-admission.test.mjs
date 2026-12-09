import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";

import { Settings, XWebServer } from "../dist/index.js";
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

test("XSettings changes only the authorize request rate for opt-in XWeb hosts", async (t) => {
  for (const [value, limit] of [[undefined, 12], [0, 12], [60, 60]]) {
    await t.test(`configured ${value ?? "default"} admits ${limit} authorize requests`, async (t) => {
      const folder = await mkdtemp(path.join(tmpdir(), "xnode-oauth-rate-"));
      const web = new XWebServer();
      web.protectOAuthMCP("/pulse-mcp");
      Settings.init(folder);
      t.after(async () => {
        await web.stop();
        Settings.close();
        await rm(folder, { recursive: true, force: true });
      });
      web.onSetup(folder);
      Settings.set("xweb", { ...Settings.get("xweb"), "listen-host": "127.0.0.1",
        "http-port": 0, "enable-wormhole": false, "oauth-authorize-requests-per-minute": value });
      // Use file readback before XWeb.load, as XNode does at startup.
      assert.equal(Settings.load(path.join(folder, "settings", "server-settings.json")), true);
      web.load();
      await web.start();
      const server = web._web_server;
      if (!server.listening) await once(server, "listening");
      const origin = `http://127.0.0.1:${server.address().port}`;
      for (let request = 0; request < limit; request++) {
        const response = await fetch(origin + "/oauth/authorize");
        assert.equal(response.status, 400); // Deliberately incomplete. No client metadata lookup.
        await response.arrayBuffer();
      }
      const denied = await fetch(origin + "/oauth/authorize");
      assert.equal(denied.status, 429);
      assert.ok(Number(denied.headers.get("retry-after")) > 0);
      await denied.arrayBuffer();
      for (let request = 0; request <= 12; request++) {
        const login = await fetch(origin + "/oauth/login", {
          method: "POST", body: new URLSearchParams({ request_id: "synthetic" }),
        });
        assert.equal(login.status, request < 12 ? 400 : 429);
        await login.arrayBuffer();
      }
    });
  }
});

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
