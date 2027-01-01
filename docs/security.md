# Xpell-Node — Security Model

## Trust Boundaries
- Transport is untrusted
- Gateway validates everything
- Modules assume validated input

## Authentication

The built-in XAuth login issues a distinct JWT for each native browser session.
XWeb also binds a verified browser JWT returned by a host's XAuth login
implementation to a native session when it sets the login cookie.
The issuing XNode process records the session ID and expiry in memory. This
applies to both the HTTP login cookie and the token returned to a trusted SDK
caller by the XAuth login command. The login identity and clearance stay the
same for separate sessions.

The existing `POST /xauth/logout` verifies and revokes the native session carried
by the login cookie, then clears the cookie. SDK callers can supply their session
as a bearer credential when no cookie is present. Logout is idempotent and
independent browser sessions retain their own expiry.

Native Wormholes REST and WebSocket dispatch use server-verified principals.
An already-open socket with an explicit AUTH, a handshake cookie, or a bearer
credential can authorize a protected command only while its credential is
current. The gateway checks freshness before authorization and again before
command execution. A command admitted before logout or expiration may finish.
Host and module policies continue to determine which guest operations are
available. Connection session identifiers are transport metadata.

Browser users with a built-in legacy native login must sign in after upgrading.
All sessions managed by the running SDK require a new login after the issuing
process restarts. Existing untracked credentials from a custom login follow
the host's policy until their original expiry. The registry is
independent of the configured XDB provider. In multi-process deployments,
both logout and authenticated requests must reach the issuing process.
Cross-worker native session validation and rolling transfer of native sessions
are unsupported. An unrecognized native browser session is denied.

Independently issued service JWTs use signature and expiry validation. API keys
continue to require the project verifier. MCP grants and issued MCP tokens
retain their own lifetimes and revocation paths. Stock Wormholes transports
apply credential freshness when a host authenticates a valid XAuth JWT.
Hosts own the credential lifetime and connection policy for other credentials
handled by their authentication callbacks.

## Authorization
- Optional clearance levels
- Enforced in gateway or module

## Logging
- Never log secrets
- Use `_trace` for correlation
