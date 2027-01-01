/**
 * Wormholes v2 — Gateway (xnode)
 *
 * The gateway is the ONLY place that:
 * - validates high-level protocol intent (kind gating)
 * - performs AUTH decisions
 * - executes REQ payloads via _x.execute()
 * - returns RES payloads as XResponseData (protocol envelope)
 *
 * Transports (WS/REST) should:
 * - parseEnvelope(raw)
 * - pass env + ctx into handleEnvelope()
 * - send back the returned envelope (if not null)
 *
 * Rules:
 * - Keep transport-agnostic (no ws/express imports).
 * - Inject connection/session metadata into XCmd._params (snake_case keys).
 * - Errors are always normalized to XError.toXData() inside XResponseData._result.
 */

import { _x } from "@xpell/core";
import { XError } from "@xpell/core";

import type { XResponseData } from "@xpell/core";
import { detect_token_type, is_jwt_current, verify_jwt } from "../XAuth/XAuthUtils.js";

import type {
  WHAny,
  WHEnvelope,
  WHHelloPayload,
  WHAuthPayload,
  WHReq,
  WHRes,
  WHContext,
  XCmd,
  WHEventPayload,
} from "./wh.types.js";

import { makeHello, makeRes, makeEnvelope } from "./wh.codec.js";
import {
  whUnauthorized,
  whForbidden,
  whUnknownKind,
  whInternal,
  whBadEnvelope,
} from "./wh.errors.js";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export const whAuthFreshness = Symbol("Wormholes credential freshness");

export type WHAuthResult = {
  _authenticated: boolean;

  // optional session id (recommended for WS)
  _sid?: string;

  // optional identity + clearance
  _clearance_level?: number;
  _user_id?: string;
  _account_id?: string;
  _agent_id?: string;
  _auth_type?: string;
  [whAuthFreshness]?: () => boolean;

  // extra payload returned to client in AUTH RES
  _result?: any;
};

export type WHGatewayOptions = {
  _node?: string;          // server node name/id
  _xpell?: string;         // xpell version (optional)
  _caps?: string[];        // hello caps override
  _require_auth?: boolean; // default true
  _auth_cookie_name?: string;

  /**
   * AUTH handler for your environment.
   * Return {_authenticated:false} to reject.
   */
  _auth?: (payload: WHAuthPayload, ctx: WHContext) => Promise<WHAuthResult> | WHAuthResult;

  /**
   * Optional policy hook: called before executing REQ.
   * Throw XError to block.
   */
  _authorize_req?: (cmd: XCmd, ctx: WHContext, requestID?: string) => Promise<void> | void;

  /**
   * Optional: allow inbound EVT from peers (default false).
   */
  _allow_inbound_evt?: boolean;
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function now(): number {
  return Date.now();
}

function isXResponseData(v: any): v is XResponseData {
  return v && typeof v === "object" && typeof v._ok === "boolean" && "_result" in v;
}

function ok(result: any, started_at: number): XResponseData {
  const ts = started_at || now();
  return {
    _ok: true,
    _ts: ts,
    _pt: now() - ts,
    _result: result,
  };
}

function err(error: any, started_at: number): XResponseData {
  const ts = started_at || now();

  const xe =
    error instanceof XError
      ? error
      : new XError("E_INTERNAL", error?.message ?? String(error), { _cause: error });

  return {
    _ok: false,
    _ts: ts,
    _pt: now() - ts,
    _result: xe.toXData(),
  };
}

function ensureParams(cmd: XCmd): Record<string, any> {
  if (!cmd._params || typeof cmd._params !== "object") cmd._params = {};
  return cmd._params;
}

function injectMeta(cmd: XCmd, ctx: WHContext): XCmd {
  const p = ensureParams(cmd);

  // transport metadata (legacy compatibility)
  if (ctx?._meta?._wid) p._wid = ctx._meta._wid;
  if (ctx?._sid) p._sid = ctx._sid;

  // 🔥 NEW: attach full context (source of truth)
  (cmd as any)._ctx = ctx;

  // routing hints
  if (ctx?._route?._from) p._from = ctx._route._from;
  if (ctx?._route?._to) p._to = ctx._route._to;

  // 🔥 SECURITY: NEVER trust client _auth
  delete p._auth;

  p._auth = {
    _authenticated: ctx?._auth?._authenticated === true,
    _clearance_level: ctx?._auth?._clearance_level ?? 0,
    _user_id: ctx?._auth?._user_id,
    _account_id: ctx?._auth?._account_id,
    _agent_id: ctx?._auth?._agent_id,
    _auth_type: ctx?._auth?._auth_type,
  };

  return cmd;
}

function requireAuthed(opts: WHGatewayOptions, ctx: WHContext): void {
  const require_auth = opts._require_auth !== false; // default true
  if (!require_auth) return;

  if (!ctx?._auth?._authenticated) {
    throw whUnauthorized("AUTH required");
  }
}

const auth_freshness = new WeakMap<NonNullable<WHContext["_auth"]>, () => boolean>();

function applyAuthResult(ctx: WHContext, result: WHAuthResult | undefined): boolean {
  const is_current = result?.[whAuthFreshness];
  if (result?._authenticated !== true || (is_current && !is_current())) {
    ctx._auth = { _authenticated: false };
    return false;
  }

  ctx._auth = {
    _authenticated: true,
    _clearance_level: result._clearance_level,
    _user_id: result._user_id,
    _account_id: result._account_id,
    _agent_id: result._agent_id,
    _auth_type: result._auth_type,
  };
  if (is_current) auth_freshness.set(ctx._auth, is_current);
  if (result._sid) ctx._sid = result._sid;
  return true;
}

async function authenticate(
  resolve: NonNullable<WHGatewayOptions["_auth"]>,
  payload: WHAuthPayload,
  ctx: WHContext,
): Promise<WHAuthResult> {
  const token = typeof payload._token === "string" && payload._token.trim()
    ? payload._token.trim()
    : ctx._meta?._token;
  // A stock transport can carry XAuth credentials through a host policy hook.
  // Bind freshness to the verified token before awaiting that hook.
  let is_current: (() => boolean) | undefined;
  if (token && detect_token_type(token) === "jwt") {
    try {
      const claims = verify_jwt(token);
      is_current = () => is_jwt_current(claims);
    } catch {
      // The host can authenticate credentials it owns, including opaque handles.
    }
  }
  const result = await resolve(payload, ctx);
  if (is_current && result?._auth_type === "jwt" && !result[whAuthFreshness]) {
    return { ...result, [whAuthFreshness]: is_current };
  }
  return result;
}

export async function resolveReqAuth(env: WHAny, ctx: WHContext, opts: WHGatewayOptions): Promise<boolean> {
  const envelope_token = typeof env._token === "string" ? env._token.trim() : "";
  const token = envelope_token || ctx._meta?._token;
  if (!opts._auth || !token) return false;

  try {
    applyAuthResult(ctx, await authenticate(opts._auth, { _token: token }, ctx));
  } catch {
    ctx._auth = { _authenticated: false };
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* Gateway                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Handle a single envelope and return an optional response envelope.
 * - Returns null when no response should be sent.
 */
export async function handleEnvelope(
  env: WHAny,
  ctx: WHContext,
  opts: WHGatewayOptions
): Promise<WHEnvelope<any> | null> {
  try {
    switch (env._kind) {
      case "HELLO": {
        // In most flows server sends HELLO proactively.
        // If a peer sends HELLO, we reply with HELLO too (harmless).
        const helloPayload: Partial<WHHelloPayload> = {
          _node: opts._node,
          _xpell: opts._xpell,
          _caps: opts._caps ?? ["reqres", "evt", "ping", "rest"],
        };
        return makeHello(helloPayload as any, { _sid: ctx?._sid, _from: env._to, _to: env._from });
      }

      case "PING": {
        // Return PONG (no XResponse envelope needed)
        const sent_ts = env?._payload?._ts;
        const rtt = typeof sent_ts === "number" ? now() - sent_ts : undefined;
        return makeEnvelope("PONG", { _ts: now(), _rtt_ms: rtt }, { _sid: ctx?._sid });
      }

      case "PONG": {
        // Usually client-side only. Server can ignore.
        return null;
      }

      case "AUTH": {
        const started = now();
        const payload = env._payload as WHAuthPayload | undefined;

        if (!opts._auth) {
          // No auth configured: reject hard (security default)
          const xres = err(whUnauthorized("AUTH not supported on this node"), started);
          return makeRes(env._id, xres);
        }

        let out: WHAuthResult;
        try {
          out = await authenticate(opts._auth, payload ?? {}, ctx);
        } catch (error) {
          ctx._auth = { _authenticated: false };
          throw error;
        }

        if (!applyAuthResult(ctx, out)) {
          const xres = err(whUnauthorized("Invalid credentials"), started);
          return makeRes(env._id, xres);
        }

        const result_payload = {
          _sid: ctx._sid,
          _clearance_level: out._clearance_level,
          _user_id: out._user_id,
          _account_id: out._account_id,
          _agent_id: out._agent_id,
          _auth_type: out._auth_type,
          ...(out._result ? { _data: out._result } : {}),
        };

        const xres = ok(result_payload, started);
        return makeRes(env._id, xres);
      }

      case "REQ": {
        let is_current = ctx._auth && auth_freshness.get(ctx._auth);
        if (is_current && !is_current()) {
          ctx._auth = { _authenticated: false };
          is_current = undefined;
        }
        requireAuthed(opts, ctx);

        const started = now();

        const req = env as WHReq;
        const cmd = req._payload as XCmd;

        if (!cmd || typeof cmd !== "object" || typeof cmd._module !== "string" || typeof cmd._op !== "string") {
          const xres = err(whBadEnvelope("REQ payload must be XCmd", { _payload: req._payload }), started);
          return makeRes(req._id, xres);
        }

        // inject transport/session meta
        injectMeta(cmd, ctx);

        // optional authz hook
        if (opts._authorize_req) {
          await opts._authorize_req(cmd, ctx, req._id);
        }

        if (is_current && !is_current()) {
          throw whUnauthorized("Credentials are no longer current");
        }

        try {
          const out = await _x.execute(cmd as any);

          // If _x.execute already returns XResponseData, pass it through.
          // Otherwise wrap raw result as ok().
          const xres = isXResponseData(out) ? (out as XResponseData) : ok(out, started);

          // If pass-through, ensure _pt at least exists (legacy safety).
          if (typeof xres._pt !== "number") xres._pt = now() - started;

          return makeRes(req._id, xres);
        } catch (e) {
          const xres = err(e, started);
          return makeRes(req._id, xres);
        }
      }

      case "RES": {
        // Server usually shouldn't receive RES (client-side concern).
        // Ignore by default.
        return null;
      }

      case "EVT": {
        // Inbound EVT from peers is disabled by default.
        if (opts._allow_inbound_evt !== true) {
          throw whForbidden("Inbound EVT not allowed");
        }

        // If you enable inbound EVT, you can handle it here (or route to _xem).
        // For now, acknowledge with RES(ok) so callers can debug.
        const started = now();
        const payload = env._payload as WHEventPayload | undefined;
        const xres = ok({ _accepted: true, _event: payload?._name }, started);
        return makeRes(env._id, xres);
      }

      default:
        throw whUnknownKind((env as any)?._kind);
    }
  } catch (e) {
    // If we can correlate, answer as RES. Otherwise return null.
    const started = now();

    // Try to respond with RES for REQ/AUTH/EVT/HELLO/PING kinds that have _id
    const rid = (env as any)?._id;
    if (typeof rid === "string" && rid.length) {
      const xres = err(e, started);
      return makeRes(rid, xres);
    }

    // nothing to reply with
    return null;
  }
}
