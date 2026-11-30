import express, { type Request, type RequestHandler, type Response } from "express";

import { getXpellMCPProtectedResourceMetadataPath } from "@xpell/mcp";
import {
  XAUTH_OAUTH_AUTHORIZATION_ENDPOINT,
  XAUTH_OAUTH_AUTHORIZATION_SERVER_METADATA_PATH,
  XAUTH_OAUTH_REVOCATION_ENDPOINT,
  XAUTH_OAUTH_TOKEN_ENDPOINT,
} from "../XAuth/XAuthOAuthMetadata.js";
import { hasXAuthOAuthPendingCapacity } from "../XAuth/XAuthOAuth.js";

export const OAUTH_MCP_MAX_PENDING = 32;
const WINDOW_MS = 60_000;
const MAX_IN_FLIGHT = 8;
const MAX_URL_LENGTH = 4_352;
const BODY_TIMEOUT_MS = 5_000;
const JSON_LIMIT = 32_768;
const FORM_LIMIT = 8_192;
type Route = {
  method: "GET" | "POST";
  bucket: Bucket;
  json?: true;
};
type Bucket = {
  limit: number;
  concurrency: number;
  started: number;
  requests: number;
  active: number;
};
type Lease = { running: boolean; release: () => void };
type AsyncRoute = (request: Request, response: Response) => Promise<void>;

function bucket(limit: number, concurrency: number): Bucket {
  return { limit, concurrency, started: performance.now(), requests: 0, active: 0 };
}

function reject(response: Response, status: number, retryAfter?: number): void {
  response.set("Cache-Control", "no-store");
  response.set("Connection", "close");
  if (retryAfter !== undefined) response.set("Retry-After", String(retryAfter));
  response.status(status).json({
    error: status === 429 ? "temporarily_unavailable" : "invalid_request",
  });
}

/** Protects one host's opt-in OAuth issuer and MCP resource. No client headers identify buckets. */
export class OAuthMCPAdmission {
  private readonly routes: Map<string, Route>;
  private readonly authorize = bucket(12, 2);
  private readonly leases = new WeakMap<Request, Lease>();
  private readonly json = express.json({ limit: JSON_LIMIT, inflate: false });
  private readonly form = express.urlencoded({ limit: FORM_LIMIT, extended: false, inflate: false, parameterLimit: 16 });
  private active = 0;

  constructor(mcpPath: string) {
    if (!/^\/[a-z0-9-]+$/.test(mcpPath) || mcpPath === "/mcp") {
      throw new Error("Expected a dedicated literal MCP path for OAuth/MCP admission.");
    }
    const get = (bucket: Bucket): Route => ({ method: "GET", bucket });
    const post = (bucket: Bucket): Route => ({ method: "POST", bucket });
    const discovery = get(bucket(60, 4));
    // Token exchange and revocation share XAuth's serialized grant queue.
    const grants = post(bucket(12, 2));
    this.routes = new Map([
      [XAUTH_OAUTH_AUTHORIZATION_ENDPOINT, get(this.authorize)],
      ["/oauth/login", post(bucket(12, 1))],
      ["/oauth/authorize/consent", post(bucket(12, 2))],
      [XAUTH_OAUTH_TOKEN_ENDPOINT, grants],
      [XAUTH_OAUTH_REVOCATION_ENDPOINT, grants],
      [XAUTH_OAUTH_AUTHORIZATION_SERVER_METADATA_PATH, discovery],
      [getXpellMCPProtectedResourceMetadataPath(mcpPath), discovery],
      [mcpPath, { ...post(bucket(120, 4)), json: true }],
    ]);
  }

  configureAuthorizeRateLimit(limit: unknown): void {
    if (typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0) {
      this.authorize.limit = limit;
    }
  }

  readonly admit: RequestHandler = (request, response, next) => {
    const rawPath = request.path;
    // Express can match case variants, trailing slashes and implicit HEAD requests.
    const canonical = rawPath.toLowerCase().replace(/\/$/, "");
    const route = this.routes.get(canonical);
    if (!route) return next();
    if (rawPath !== canonical || request.method !== route.method) return reject(response, 404);
    if (request.originalUrl.length > MAX_URL_LENGTH) return reject(response, 414);

    const limit = route.json ? JSON_LIMIT : FORM_LIMIT;
    const length = Number(request.headers["content-length"] ?? 0);
    const hasBody = length !== 0 || request.headers["transfer-encoding"] !== undefined;
    if (hasBody && (route.method === "GET" || length > limit)) return reject(response, 413);

    const group = route.bucket;
    const now = performance.now();
    if (now - group.started >= WINDOW_MS) {
      group.started = now;
      group.requests = 0;
    }
    if (group.requests >= group.limit) {
      return reject(response, 429, Math.ceil((group.started + WINDOW_MS - now) / 1000));
    }
    if (this.active >= MAX_IN_FLIGHT || group.active >= group.concurrency ||
        (canonical === XAUTH_OAUTH_AUTHORIZATION_ENDPOINT &&
          !hasXAuthOAuthPendingCapacity(OAUTH_MCP_MAX_PENDING - group.active))) {
      return reject(response, 429, 1);
    }
    group.requests++;
    if (hasBody && !request.is(route.json ? "application/json" : "application/x-www-form-urlencoded")) {
      return reject(response, 415);
    }

    this.active++;
    group.active++;
    const lease: Lease = {
      running: false,
      release: () => {
        if (!this.leases.delete(request)) return;
        this.active--;
        group.active--;
      },
    };
    this.leases.set(request, lease);
    const onEnd = () => { if (!lease.running) lease.release(); };
    response.once("finish", onEnd);
    response.once("close", onEnd);
    if (!hasBody) return next();

    const deadline = setTimeout(() => reject(response, 408), BODY_TIMEOUT_MS);
    response.once("close", () => clearTimeout(deadline));
    (route.json ? this.json : this.form)(request, response, (error?: { status?: number }) => {
      clearTimeout(deadline);
      if (response.headersSent || response.destroyed) return;
      if (error) return reject(response, error.status === 413 || error.status === 415 ? error.status : 400);
      next();
    });
  };

  handles(request: Request): boolean {
    return this.leases.has(request);
  }

  wrap(handler: AsyncRoute): AsyncRoute {
    return async (request, response) => {
      const lease = this.leases.get(request);
      if (response.destroyed) return lease?.release();
      if (!lease) return handler(request, response);
      lease.running = true;
      try {
        await handler(request, response);
      } finally {
        // A peer disconnect must not free a slot while native async work is still running.
        lease.release();
      }
    };
  }
}
